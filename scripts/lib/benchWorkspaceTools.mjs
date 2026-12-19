// Workspace file and command tools for the openai-compat bench agent.

import { spawnSync } from 'node:child_process';
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const MAX_OUTPUT_CHARS = 12_000;
const CMD_TIMEOUT_MS = 60_000;
const SANDBOX_EXEC = '/usr/bin/sandbox-exec';

export function truncate(text) {
  const value = String(text ?? '');
  return value.length > MAX_OUTPUT_CHARS ? `${value.slice(0, MAX_OUTPUT_CHARS)}\n…[truncated]` : value;
}

const isInside = (root, target) => target === root || target.startsWith(`${root}${path.sep}`);

function pathExists(target) {
  try {
    lstatSync(target);
    return true;
  } catch {
    return false;
  }
}

// Resolves through the deepest existing ancestor so no symlink on the path can leave the root.
function resolveInside(workDir, relPath) {
  const root = realpathSync(workDir);
  const target = path.resolve(root, String(relPath ?? '') || '.');
  let existing = target;
  while (isInside(root, existing) && !pathExists(existing)) existing = path.dirname(existing);
  let resolved = null;
  try {
    if (isInside(root, existing)) resolved = path.join(realpathSync(existing), path.relative(existing, target));
  } catch {
    // A dangling link has no real path to check.
  }
  if (resolved === null || !isInside(root, resolved)) throw new Error(`Path escapes workspace: ${relPath}`);
  return resolved;
}

function listWorkspaceFiles(workDir, relDir = '.') {
  const base = realpathSync(workDir);
  const root = resolveInside(workDir, relDir);
  const out = [];
  const walk = current => {
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      if (entry.name === '.git' || entry.name === '.agents' || entry.name === 'node_modules') continue;
      const full = path.join(current, entry.name);
      const rel = path.relative(base, full);
      if (entry.isDirectory()) walk(full);
      else if (entry.isFile()) out.push(rel);
      if (out.length >= 200) return;
    }
  };
  if (existsSync(root)) walk(root);
  return out.sort();
}

export function baseTools() {
  return [
    {
      type: 'function',
      function: {
        name: 'list_files',
        description: 'List files inside the workspace directory.',
        parameters: {
          type: 'object',
          properties: { dir: { type: 'string', description: 'Optional relative subdirectory.' } },
        },
      },
    },
    {
      type: 'function',
      function: {
        name: 'read_file',
        description: 'Read a UTF-8 file inside the workspace.',
        parameters: {
          type: 'object',
          properties: { path: { type: 'string', description: 'Relative file path.' } },
          required: ['path'],
        },
      },
    },
    {
      type: 'function',
      function: {
        name: 'write_file',
        description: 'Write UTF-8 text to a file inside the workspace, replacing its contents.',
        parameters: {
          type: 'object',
          properties: {
            path: { type: 'string', description: 'Relative file path.' },
            content: { type: 'string', description: 'Complete file content.' },
          },
          required: ['path', 'content'],
        },
      },
    },
    {
      type: 'function',
      function: {
        name: 'run_command',
        description: 'Run a shell command in the workspace root.',
        parameters: {
          type: 'object',
          properties: { command: { type: 'string', description: 'Shell command to execute.' } },
          required: ['command'],
        },
      },
    },
  ];
}

// Writes stay in the work tree and temp dirs, and remote network is denied, as Codex's workspace-write sandbox does.
function commandProfile(workDir) {
  if (process.env.GOCACHE) mkdirSync(process.env.GOCACHE, { recursive: true });
  const writable = [workDir, os.tmpdir(), '/private/tmp', process.env.GOCACHE].filter(Boolean).map(dir => realpathSync(dir));
  return [
    '(version 1)',
    '(allow default)',
    '(deny file-write*)',
    `(allow file-write* (subpath "/dev") ${writable.map(dir => `(subpath ${JSON.stringify(dir)})`).join(' ')})`,
    '(deny network-outbound (remote ip))',
    '(allow network-outbound (remote ip "localhost:*"))',
  ].join('\n');
}

function runCommand(workDir, command, secretEnv) {
  if (process.platform !== 'darwin' || !existsSync(SANDBOX_EXEC)) {
    return 'Error: run_command needs macOS sandbox-exec to keep the command inside the workspace.';
  }
  const env = { ...process.env };
  if (secretEnv) delete env[secretEnv];
  const result = spawnSync(SANDBOX_EXEC, ['-p', commandProfile(workDir), 'sh', '-c', command], {
    cwd: workDir,
    encoding: 'utf8',
    timeout: CMD_TIMEOUT_MS,
    env,
  });
  const parts = [`exit ${result.status ?? -1}`];
  if (result.stdout) parts.push(`stdout:\n${result.stdout}`);
  if (result.stderr) parts.push(`stderr:\n${result.stderr}`);
  if (result.error) parts.push(`error: ${result.error.message}`);
  return truncate(parts.join('\n'));
}

export function runWorkspaceTool(workDir, name, args, { secretEnv } = {}) {
  if (name === 'list_files') {
    return listWorkspaceFiles(workDir, args?.dir ?? '.').join('\n') || '(empty)';
  }
  if (name === 'read_file') {
    return truncate(readFileSync(resolveInside(workDir, args.path), 'utf8'));
  }
  if (name === 'write_file') {
    const target = resolveInside(workDir, args.path);
    mkdirSync(path.dirname(target), { recursive: true });
    writeFileSync(target, String(args.content ?? ''), 'utf8');
    return `Wrote ${args.path}`;
  }
  if (name === 'run_command') return runCommand(workDir, String(args.command ?? ''), secretEnv);
  throw new Error(`Unknown tool: ${name}`);
}
