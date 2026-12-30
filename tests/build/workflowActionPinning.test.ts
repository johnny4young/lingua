import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { relative, resolve } from 'node:path';
import { load } from 'js-yaml';
import { describe, expect, it } from 'vitest';

const ROOT = resolve(__dirname, '../..');
const WORKFLOWS_DIR = resolve(ROOT, '.github/workflows');
const ACTIONS_DIR = resolve(ROOT, '.github/actions');

const SHA_PINNED_USES_RE = /^[^@\s]+@[0-9a-f]{40}$/u;
const DIGEST_PINNED_DOCKER_RE = /^docker:\/\/[^@\s]+@sha256:[0-9a-f]{64}$/u;

interface WorkflowStep {
  name?: string;
  uses?: unknown;
}

interface WorkflowJob {
  uses?: unknown;
  secrets?: unknown;
  steps?: unknown;
}

interface WorkflowDocument {
  jobs?: Record<string, WorkflowJob | null | undefined>;
  runs?: {
    steps?: unknown;
  };
}

function isPinnedRemoteUses(uses: string): boolean {
  if (uses.startsWith('./')) {
    return true;
  }
  if (uses.startsWith('docker://')) {
    return DIGEST_PINNED_DOCKER_RE.test(uses);
  }
  return SHA_PINNED_USES_RE.test(uses);
}

function collectWorkflowPinViolations(
  fileLabel: string,
  doc: WorkflowDocument | null | undefined
): string[] {
  if (!doc || typeof doc !== 'object') {
    return [];
  }

  const violations: string[] = [];

  if (doc.jobs && typeof doc.jobs === 'object') {
    for (const [jobId, job] of Object.entries(doc.jobs)) {
      if (!job || typeof job !== 'object') {
        continue;
      }

      if (typeof job.uses === 'string') {
        if (!isPinnedRemoteUses(job.uses)) {
          violations.push(`${fileLabel}:${jobId} -> unpinned uses: ${job.uses}`);
        }
        if (job.secrets === 'inherit' && !job.uses.startsWith('./')) {
          violations.push(
            `${fileLabel}:${jobId} -> remote reusable workflow uses secrets: inherit (${job.uses})`
          );
        }
      }

      if (Array.isArray(job.steps)) {
        for (const [index, rawStep] of job.steps.entries()) {
          const step = rawStep as WorkflowStep | null | undefined;
          if (
            step &&
            typeof step === 'object' &&
            typeof step.uses === 'string' &&
            !isPinnedRemoteUses(step.uses)
          ) {
            const stepLabel =
              typeof step.name === 'string' && step.name.length > 0 ? step.name : `step[${index}]`;
            violations.push(`${fileLabel}:${jobId}:${stepLabel} -> unpinned uses: ${step.uses}`);
          }
        }
      }
    }
  }

  if (doc.runs && typeof doc.runs === 'object' && Array.isArray(doc.runs.steps)) {
    for (const [index, rawStep] of doc.runs.steps.entries()) {
      const step = rawStep as WorkflowStep | null | undefined;
      if (
        step &&
        typeof step === 'object' &&
        typeof step.uses === 'string' &&
        !isPinnedRemoteUses(step.uses)
      ) {
        const stepLabel =
          typeof step.name === 'string' && step.name.length > 0 ? step.name : `step[${index}]`;
        violations.push(`${fileLabel}:runs:${stepLabel} -> unpinned uses: ${step.uses}`);
      }
    }
  }

  return violations;
}

function listYamlFiles(dir: string): string[] {
  if (!existsSync(dir)) {
    return [];
  }

  const results: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const fullPath = resolve(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...listYamlFiles(fullPath));
    } else if (entry.isFile() && /\.(?:ya?ml)$/u.test(entry.name)) {
      results.push(fullPath);
    }
  }
  return results.sort();
}

describe('workflow action pinning', () => {
  describe('isPinnedRemoteUses', () => {
    it('accepts full 40-char commit SHAs, local refs, and digest-pinned docker refs', () => {
      const sha = 'edb97b18099071dcc23789ecc1c799f8ea08f986';
      const digest = 'a'.repeat(64);

      expect(isPinnedRemoteUses(`centinela-dev/centinela@${sha}`)).toBe(true);
      expect(
        isPinnedRemoteUses(
          `centinela-dev/centinela/.github/workflows/reusable-centinela-execute.yml@${sha}`
        )
      ).toBe(true);
      expect(isPinnedRemoteUses('./.github/workflows/deploy-web.yml')).toBe(true);
      expect(isPinnedRemoteUses('./.github/actions/local-step')).toBe(true);
      expect(isPinnedRemoteUses(`docker://alpine@sha256:${digest}`)).toBe(true);
    });

    it('rejects mutable tags, branches, short SHAs, and unpinned docker refs', () => {
      expect(isPinnedRemoteUses('centinela-dev/centinela@v1')).toBe(false);
      expect(isPinnedRemoteUses('actions/checkout@v7')).toBe(false);
      expect(isPinnedRemoteUses('owner/repo@main')).toBe(false);
      expect(isPinnedRemoteUses('owner/repo@edb97b18')).toBe(false);
      expect(isPinnedRemoteUses('owner/repo@EDB97B18099071DCC23789ECC1C799F8EA08F986')).toBe(false);
      expect(isPinnedRemoteUses('docker://alpine:3.20')).toBe(false);
      expect(isPinnedRemoteUses('docker://alpine@sha256:deadbeef')).toBe(false);
    });
  });

  describe('collectWorkflowPinViolations', () => {
    it('flags unpinned job and step uses and remote reusable workflows with secrets: inherit', () => {
      const sha = 'edb97b18099071dcc23789ecc1c799f8ea08f986';
      const doc: WorkflowDocument = {
        jobs: {
          review: {
            steps: [{ uses: 'centinela-dev/centinela@v1' }],
          },
          execute: {
            uses: `centinela-dev/centinela/.github/workflows/reusable-centinela-execute.yml@${sha}`,
            secrets: 'inherit',
          },
          unpinnedCall: {
            uses: 'org/repo/.github/workflows/reusable.yml@v2',
          },
          localCall: {
            uses: './.github/workflows/deploy-web.yml',
            secrets: 'inherit',
          },
        },
      };

      const violations = collectWorkflowPinViolations('.github/workflows/example.yml', doc);
      expect(violations).toEqual([
        '.github/workflows/example.yml:review:step[0] -> unpinned uses: centinela-dev/centinela@v1',
        `.github/workflows/example.yml:execute -> remote reusable workflow uses secrets: inherit (centinela-dev/centinela/.github/workflows/reusable-centinela-execute.yml@${sha})`,
        '.github/workflows/example.yml:unpinnedCall -> unpinned uses: org/repo/.github/workflows/reusable.yml@v2',
      ]);

      const compositeViolations = collectWorkflowPinViolations('.github/actions/local/action.yml', {
        runs: { steps: [{ name: 'Checkout', uses: 'actions/checkout@v4' }] },
      });
      expect(compositeViolations).toEqual([
        '.github/actions/local/action.yml:runs:Checkout -> unpinned uses: actions/checkout@v4',
      ]);
    });
  });

  // Workflows with write or OIDC permissions must pin third-party actions and
  // reusable workflows to immutable commit SHAs and never forward all secrets
  // to remote reusable workflows.
  it('pins every remote action and reusable workflow across .github/ to an immutable SHA', () => {
    const files = [...listYamlFiles(WORKFLOWS_DIR), ...listYamlFiles(ACTIONS_DIR)];
    expect(files.length).toBeGreaterThan(0);

    const violations: string[] = [];
    for (const filePath of files) {
      const fileLabel = relative(ROOT, filePath);
      const parsed = load(readFileSync(filePath, 'utf-8')) as WorkflowDocument | null | undefined;
      violations.push(...collectWorkflowPinViolations(fileLabel, parsed));
    }

    expect(violations, violations.join('\n')).toEqual([]);
  });
});
