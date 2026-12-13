import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { chmod, mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { rgPath } from '@vscode/ripgrep';

vi.mock('electron', () => ({
  app: { isPackaged: false },
}));

import {
  searchProjectText,
  type ProjectTextSearchRequest,
} from '../../src/main/ipc/fs/projectTextSearch';

let projectRoot: string;

beforeEach(async () => {
  projectRoot = await mkdtemp(path.join(process.cwd(), '.tmp-project-text-search-'));
});

afterEach(async () => {
  await rm(projectRoot, { recursive: true, force: true });
});

function request(overrides: Partial<ProjectTextSearchRequest> = {}): ProjectTextSearchRequest {
  return {
    searchRootAbsolutePath: projectRoot,
    rootRelativePath: '',
    query: 'needle',
    caseSensitive: false,
    maxMatchesPerFile: 20,
    maxTotalMatches: 500,
    maxFileSize: 1_000_000,
    maxFilesScanned: 5_000,
    ...overrides,
  };
}

describe('projectTextSearch', () => {
  it('keeps ripgrep output equivalent to the JavaScript fallback', async () => {
    await mkdir(path.join(projectRoot, 'src'), { recursive: true });
    await mkdir(path.join(projectRoot, '.hidden'), { recursive: true });
    await mkdir(path.join(projectRoot, 'node_modules'), { recursive: true });
    await writeFile(
      path.join(projectRoot, 'src', 'unicode.ts'),
      'αβ needle first needle second\n',
      'utf8'
    );
    await writeFile(path.join(projectRoot, '.env'), 'NEEDLE=1\n', 'utf8');
    await writeFile(path.join(projectRoot, '.otherdot'), 'needle\n', 'utf8');
    await writeFile(path.join(projectRoot, '.hidden', 'secret.txt'), 'needle\n', 'utf8');
    await writeFile(path.join(projectRoot, '.hidden', '.env'), 'needle\n', 'utf8');
    await writeFile(path.join(projectRoot, 'node_modules', 'dependency.js'), 'needle\n', 'utf8');
    await writeFile(
      path.join(projectRoot, 'binary.bin'),
      `needle${String.fromCharCode(0)}binary`,
      'utf8'
    );

    const nativeResponse = await searchProjectText(request({ ripgrepCandidates: [rgPath] }));
    const fallbackResponse = await searchProjectText(
      request({ ripgrepCandidates: ['/definitely/missing/rg'] })
    );

    expect(nativeResponse).toEqual(fallbackResponse);
    expect(nativeResponse.filesCapped).toBe(false);
    expect(nativeResponse.timedOut).toBe(false);
    expect(nativeResponse.results.map(result => result.relativePath)).toEqual([
      '.env',
      'src/unicode.ts',
    ]);
    expect(nativeResponse.results[1]!.matches).toEqual([
      expect.objectContaining({
        line: 1,
        column: 4,
        matchStart: 3,
        matchEnd: 9,
      }),
    ]);
  });

  it('passes leading-dash queries as literal patterns', async () => {
    await writeFile(path.join(projectRoot, 'flags.txt'), 'prefix -needle suffix\n', 'utf8');

    const response = await searchProjectText(
      request({
        query: '-needle',
        caseSensitive: true,
        ripgrepCandidates: [rgPath],
      })
    );

    expect(response.results).toEqual([
      {
        relativePath: 'flags.txt',
        matches: [
          expect.objectContaining({
            line: 1,
            column: 8,
            matchStart: 7,
            matchEnd: 14,
          }),
        ],
      },
    ]);
  });

  it('keeps Unicode case folding equivalent across native and fallback search', async () => {
    await writeFile(path.join(projectRoot, 'unicode.txt'), 'ſurface\n', 'utf8');

    const nativeResponse = await searchProjectText(
      request({
        query: 's',
        ripgrepCandidates: [rgPath],
      })
    );
    const fallbackResponse = await searchProjectText(
      request({
        query: 's',
        ripgrepCandidates: ['/definitely/missing/rg'],
      })
    );

    expect(nativeResponse).toEqual(fallbackResponse);
    expect(nativeResponse.results).toEqual([
      {
        relativePath: 'unicode.txt',
        matches: [
          expect.objectContaining({
            line: 1,
            column: 1,
            matchStart: 0,
            matchEnd: 1,
          }),
        ],
      },
    ]);
  });

  it('falls back after an executable starts but exits unsuccessfully', async () => {
    await writeFile(path.join(projectRoot, 'main.ts'), 'const needle = true;\n', 'utf8');

    const response = await searchProjectText(
      request({
        ripgrepCandidates: [process.execPath],
      })
    );

    expect(response.timedOut).toBe(false);
    expect(response.results).toEqual([
      {
        relativePath: 'main.ts',
        matches: [
          expect.objectContaining({
            line: 1,
            column: 7,
          }),
        ],
      },
    ]);
  });

  it('reports filesCapped when the tree has more files than maxFilesScanned', async () => {
    await Promise.all(
      ['a.ts', 'b.ts', 'c.ts', 'd.ts'].map(name =>
        writeFile(path.join(projectRoot, name), 'needle\n', 'utf8')
      )
    );

    const nativeResponse = await searchProjectText(
      request({
        maxFilesScanned: 2,
        ripgrepCandidates: [rgPath],
      })
    );
    expect(nativeResponse.filesCapped).toBe(true);
    expect(nativeResponse.timedOut).toBe(false);
    expect(nativeResponse.results.length).toBeLessThanOrEqual(2);

    const fallbackResponse = await searchProjectText(
      request({
        maxFilesScanned: 2,
        ripgrepCandidates: ['/definitely/missing/rg'],
      })
    );
    expect(fallbackResponse.filesCapped).toBe(true);
    expect(fallbackResponse.timedOut).toBe(false);
    expect(fallbackResponse.results.map(result => result.relativePath)).toEqual(['a.ts', 'b.ts']);
  });

  it('respects .gitignore by default and includes ignored files when includeGitIgnored is true', async () => {
    await mkdir(path.join(projectRoot, 'generated'), { recursive: true });
    await mkdir(path.join(projectRoot, 'src'), { recursive: true });
    await writeFile(path.join(projectRoot, '.gitignore'), 'generated/\n', 'utf8');
    await writeFile(path.join(projectRoot, 'generated', 'output.ts'), 'const needle = 1;\n', 'utf8');
    await writeFile(path.join(projectRoot, 'src', 'app.ts'), 'const needle = 2;\n', 'utf8');

    const defaultResponse = await searchProjectText(request({ ripgrepCandidates: [rgPath] }));
    expect(defaultResponse.results.map(result => result.relativePath)).toEqual(['src/app.ts']);

    const includeIgnoredResponse = await searchProjectText(
      request({
        includeGitIgnored: true,
        ripgrepCandidates: [rgPath],
      })
    );
    expect(includeIgnoredResponse.results.map(result => result.relativePath)).toEqual([
      'generated/output.ts',
      'src/app.ts',
    ]);
  });

  it.skipIf(process.platform === 'win32')(
    'returns partial matches with timedOut on ripgrep timeout without falling back to JavaScript',
    async () => {
      await writeFile(path.join(projectRoot, 'first.ts'), 'const needle = 1;\n', 'utf8');
      await writeFile(path.join(projectRoot, 'second.ts'), 'const needle = 2;\n', 'utf8');

      const fakeRgDir = await mkdtemp(path.join(process.cwd(), '.tmp-fake-rg-'));
      const fakeRgPath = path.join(fakeRgDir, 'rg');
      const matchJson = JSON.stringify({
        type: 'match',
        data: {
          path: { text: './first.ts' },
          lines: { text: 'const needle = 1;\n' },
          line_number: 1,
          submatches: [{ start: 6, end: 12 }],
        },
      });
      // Emit one match immediately from a lightweight shell script, then stall past the deadline.
      const escapedJson = matchJson.replace(/'/g, `'\\''`);
      const script = ['#!/bin/sh', `printf '%s\\n' '${escapedJson}'`, 'exec sleep 10'].join('\n');
      try {
        await writeFile(fakeRgPath, script, 'utf8');
        await chmod(fakeRgPath, 0o755);

        const response = await searchProjectText(
          request({
            ripgrepCandidates: [fakeRgPath],
            ripgrepTimeoutMs: 400,
          })
        );

        expect(response.timedOut).toBe(true);
        // If JavaScript fallback had run, second.ts would also be present.
        expect(response.results.map(result => result.relativePath)).toEqual(['first.ts']);
        expect(response.results[0]!.matches).toHaveLength(1);
      } finally {
        await rm(fakeRgDir, { recursive: true, force: true });
      }
    }
  );

  it('returns no partial results when the request is already canceled', async () => {
    await writeFile(path.join(projectRoot, 'main.ts'), 'needle\n', 'utf8');
    const controller = new AbortController();
    controller.abort();

    await expect(searchProjectText(request({ signal: controller.signal }))).resolves.toEqual({
      results: [],
      filesCapped: false,
      timedOut: false,
    });
  });
});
