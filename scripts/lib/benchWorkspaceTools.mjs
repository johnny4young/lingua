// Workspace file and command tools for the openai-compat bench agent.

import { spawn } from 'node:child_process';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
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

const repoCli = path.resolve(import.meta.dirname, '../../dist/cli');
const ENV_ALLOWLIST = ['PATH', 'LANG', 'LC_ALL', 'LC_CTYPE', 'TERM', 'TMPDIR', 'GOCACHE', 'GOFLAGS'];
let scratchHome = null;
let activeGroup = null;

const realDirs = dirs => [...new Set(dirs.filter(dir => dir && existsSync(dir)).map(dir => realpathSync(dir)))];
const subpaths = dirs => dirs.map(dir => `(subpath ${JSON.stringify(dir)})`).join(' ');

// Like Codex's workspace-write, plus no reads of the user's home outside the work tree and toolchains,
// since command output goes back to the model endpoint.
function commandProfile(workDir) {
  if (process.env.GOCACHE) mkdirSync(process.env.GOCACHE, { recursive: true });
  const writable = realDirs([workDir, os.tmpdir(), '/private/tmp', process.env.GOCACHE]);
  const nodeRoot = path.dirname(path.dirname(realpathSync(process.execPath)));
  const readable = realDirs([...writable, repoCli, nodeRoot, ...(process.env.PATH ?? '').split(path.delimiter)]);
  return [
    '(version 1)',
    '(allow default)',
    `(deny file-read-data (subpath ${JSON.stringify(realpathSync(os.homedir()))}))`,
    `(allow file-read-data ${subpaths(readable)})`,
    '(deny file-write*)',
    `(allow file-write* (subpath "/dev") ${subpaths(writable)})`,
    '(deny network-outbound)',
    '(allow network-outbound (remote ip "localhost:*"))',
  ].join('\n');
}

function commandEnv() {
  scratchHome ??= mkdtempSync(path.join(os.tmpdir(), 'bench-home-'));
  const env = { HOME: scratchHome };
  for (const name of ENV_ALLOWLIST) if (process.env[name] !== undefined) env[name] = process.env[name];
  return env;
}

// Runs in its own process group, killed once the shell exits, so nothing outlives the call.
function runCommand(workDir, command) {
  if (process.platform !== 'darwin' || !existsSync(SANDBOX_EXEC)) {
    return 'Error: run_command needs macOS sandbox-exec to keep the command inside the workspace.';
  }
  return new Promise(resolve => {
    const child = spawn(SANDBOX_EXEC, ['-p', commandProfile(workDir), 'sh', '-c', command], {
      cwd: workDir,
      env: commandEnv(),
      detached: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    let status = null;
    child.stdout.setEncoding('utf8').on('data', chunk => (stdout += chunk));
    child.stderr.setEncoding('utf8').on('data', chunk => (stderr += chunk));
    activeGroup = child.pid;
    const killGroup = () => {
      try {
        process.kill(-child.pid, 'SIGKILL');
      } catch {
        // Already gone.
      }
    };
    let done = false;
    const finish = error => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      killGroup();
      activeGroup = null;
      child.stdout.destroy();
      child.stderr.destroy();
      const parts = [`exit ${status ?? -1}`];
      if (stdout) parts.push(`stdout:\n${stdout}`);
      if (stderr) parts.push(`stderr:\n${stderr}`);
      if (error) parts.push(`error: ${error}`);
      resolve(truncate(parts.join('\n')));
    };
    let timer = setTimeout(() => finish(`timed out after ${CMD_TIMEOUT_MS} ms`), CMD_TIMEOUT_MS);
    child.on('error', error => finish(error.message));
    child.on('close', () => finish());
    child.on('exit', code => {
      status = code;
      // Killing the group closes pipes held by background children; a setsid escapee gets a short drain.
      killGroup();
      clearTimeout(timer);
      timer = setTimeout(() => finish(), 500);
    });
  });
}

export async function runWorkspaceTool(workDir, name, args) {
  if (name === 'list_files') {
    return listWorkspaceFiles(workDir, args?.dir ?? '.').join('\n') || '(empty)';
  }
  if (name === 'read_file') {
    const target = resolveInside(workDir, args.path);
    if (!statSync(target).isFile()) throw new Error(`Not a regular file: ${args.path}`);
    return truncate(readFileSync(target, 'utf8'));
  }
  if (name === 'write_file') {
    const target = resolveInside(workDir, args.path);
    mkdirSync(path.dirname(target), { recursive: true });
    writeFileSync(target, String(args.content ?? ''), 'utf8');
    return `Wrote ${args.path}`;
  }
  if (name === 'run_command') return runCommand(workDir, String(args.command ?? ''));
  throw new Error(`Unknown tool: ${name}`);
}

export function disposeWorkspaceTools() {
  if (activeGroup) {
    try {
      process.kill(-activeGroup, 'SIGKILL');
    } catch {
      // Already gone.
    }
  }
  if (scratchHome) rmSync(scratchHome, { recursive: true, force: true });
  scratchHome = null;
}
