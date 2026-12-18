import { open, readdir, realpath, stat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { McpServer } from '@modelcontextprotocol/server';
import * as z from 'zod/v4';
import type { LocalMcpToolName, LocalMcpWorkbenchAnswer, LocalMcpWorkbenchRequest } from '../shared/localMcp';
import { sanitizeWorkbenchTab, sanitizeWorkbenchTabs, sanitizeWorkbenchTests, type WorkbenchPolicy } from './localMcpWorkbench';
import { resolveCapabilityPath } from './ipc/projectCapabilities';
import { searchProjectText } from './ipc/fs/projectTextSearch';
import { shouldHide } from './ipc/fs/fsShared';

const MAX_RELATIVE_PATH_CHARS = 4_096;
const MAX_READ_BYTES = 512 * 1024;
const DEFAULT_READ_BYTES = 128 * 1024;
const MAX_READ_OFFSET = 128 * 1024 * 1024;
const MAX_TREE_DEPTH = 6;
const MAX_TREE_ENTRIES = 500;
const MAX_SEARCH_QUERY_CHARS = 256;
const MAX_SEARCH_RESULTS = 250;

const SECRET_DIRECTORIES = new Set(['.aws', '.docker', '.gnupg', '.kube', '.ssh']);
const SECRET_FILE_NAMES = new Set([
  '.envrc',
  '.htpasswd',
  '.my.cnf',
  '.netrc',
  '.npmrc',
  '.pgpass',
  '.pypirc',
  '_netrc',
  'credentials',
  'credentials.json',
  'id_dsa',
  'id_ecdsa',
  'id_ecdsa_sk',
  'id_ed25519',
  'id_ed25519_sk',
  'id_rsa',
  'kubeconfig',
  'service-account.json',
  'service_account.json',
  'token',
  'tokens.json',
]);
const SECRET_EXTENSIONS = new Set(['.jks', '.key', '.keystore', '.p12', '.pfx', '.pem']);

interface LocalMcpToolContext {
  readonly rootId: string;
  readonly projectName: string;
  readonly appVersion: string;
  readonly onToolCall: (name: LocalMcpToolName) => void;
  readonly queryWorkbench?: (request: LocalMcpWorkbenchRequest) => Promise<LocalMcpWorkbenchAnswer>;
  readonly isServerActive?: () => boolean;
}

interface ProjectTreeEntry {
  readonly path: string;
  readonly type: 'directory' | 'file';
}

function normalizeRelativePath(value: string): string {
  return value.replace(/\\/g, '/').replace(/^\/+/, '').replace(/\/+$/, '');
}

export function isLocalMcpSensitivePath(relativePath: string): boolean {
  const segments = normalizeRelativePath(relativePath)
    .split('/')
    .filter(Boolean)
    .map(segment => segment.toLowerCase());
  if (segments.some(segment => SECRET_DIRECTORIES.has(segment))) return true;
  const name = segments.at(-1) ?? '';
  if (SECRET_FILE_NAMES.has(name)) return true;
  if (name === '.env' || name.startsWith('.env.')) return true;
  if (name === 'secrets' || name.startsWith('secrets.')) return true;
  return SECRET_EXTENSIONS.has(path.extname(name));
}

function textResult(value: unknown) {
  return {
    content: [{ type: 'text' as const, text: JSON.stringify(value) }],
    structuredContent: value as Record<string, unknown>,
  };
}

function errorResult(message: string) {
  return {
    content: [{ type: 'text' as const, text: message }],
    isError: true as const,
  };
}

async function resolveReadablePath(rootId: string, relativePath: string) {
  const normalized = normalizeRelativePath(relativePath);
  if (relativePath.length > MAX_RELATIVE_PATH_CHARS) {
    throw new Error('path-too-long');
  }
  if (isLocalMcpSensitivePath(normalized)) {
    throw new Error('sensitive-path');
  }
  const resolution = await resolveCapabilityPath(rootId, normalized, 'read');
  if (!resolution.ok) throw new Error('path-not-authorized');
  // The approved root may itself be a symlink. Compare both canonical paths,
  // not the display root against the resolved target (which hides aliases).
  const root = await resolveCapabilityPath(rootId, '', 'read');
  if (!root.ok) throw new Error('path-not-authorized');
  const canonicalRelative = path.relative(root.absolutePath, resolution.absolutePath);
  if (isLocalMcpSensitivePath(canonicalRelative)) throw new Error('sensitive-path');
  return { ...resolution, normalized };
}

async function collectTree(
  rootId: string,
  absoluteRoot: string,
  relativeRoot: string,
  depth: number,
  maxEntries: number
): Promise<{ entries: ProjectTreeEntry[]; truncated: boolean }> {
  const entries: ProjectTreeEntry[] = [];
  let truncated = false;

  async function walk(absoluteDirectory: string, relativeDirectory: string, level: number) {
    if (entries.length >= maxEntries) {
      truncated = true;
      return;
    }
    let children;
    try {
      children = await readdir(absoluteDirectory, { withFileTypes: true });
    } catch {
      return;
    }
    children.sort((left, right) => left.name.localeCompare(right.name));
    for (const child of children) {
      if (entries.length >= maxEntries) {
        truncated = true;
        return;
      }
      if (shouldHide(child.name)) continue;
      const relativePath = [relativeDirectory, child.name].filter(Boolean).join('/');
      if (isLocalMcpSensitivePath(relativePath)) continue;
      // Preserve omission of symlink entries, and recheck actual destinations
      // for regular entries before exposing or descending into them.
      if (!child.isDirectory() && !child.isFile()) continue;
      let readable;
      try {
        readable = await resolveReadablePath(rootId, relativePath);
      } catch {
        continue;
      }
      if (child.isDirectory()) {
        entries.push({ path: relativePath, type: 'directory' });
        if (level < depth) {
          await walk(readable.absolutePath, relativePath, level + 1);
        }
      } else if (child.isFile()) {
        entries.push({ path: relativePath, type: 'file' });
      }
    }
  }

  await walk(absoluteRoot, relativeRoot, 1);
  return { entries, truncated };
}

export function registerLocalMcpTools(server: McpServer, context: LocalMcpToolContext): void {
  const readOnlyAnnotations = {
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  } as const;

  server.registerTool(
    'lingua_project_info',
    {
      title: 'Lingua project information',
      description:
        'Describe the project approved in Lingua and the exact read-only MCP capability surface. Does not reveal the host path or authorization token.',
      annotations: readOnlyAnnotations,
    },
    async () => {
      context.onToolCall('lingua_project_info');
      const root = await resolveCapabilityPath(context.rootId, '', 'read');
      if (!root.ok) return errorResult('The approved Lingua project is no longer available.');
      return textResult({
        projectName: context.projectName,
        server: { name: 'Lingua', version: context.appVersion },
        access: 'read-only',
        capabilities: [
          'project-info',
          'list-files',
          'read-text-file',
          'literal-search',
          ...(context.queryWorkbench ? ['workbench-tabs', 'read-tab', 'project-tests'] : []),
        ],
        exclusions: ['writes', 'execution', 'network', 'known-secret-files', 'binary-files'],
      });
    }
  );

  server.registerTool(
    'lingua_list_files',
    {
      title: 'List Lingua project files',
      description:
        'List visible regular files and directories below a relative project path. Vendor, build, hidden, symlink, and known secret-bearing entries are omitted.',
      inputSchema: z.object({
        path: z.string().max(MAX_RELATIVE_PATH_CHARS).default(''),
        depth: z.number().int().min(1).max(MAX_TREE_DEPTH).default(2),
        maxEntries: z.number().int().min(1).max(MAX_TREE_ENTRIES).default(200),
      }),
      annotations: readOnlyAnnotations,
    },
    async ({ path: relativePath, depth, maxEntries }) => {
      context.onToolCall('lingua_list_files');
      try {
        const resolved = await resolveReadablePath(context.rootId, relativePath);
        const info = await stat(resolved.absolutePath);
        if (!info.isDirectory())
          return errorResult('The requested project path is not a directory.');
        const result = await collectTree(
          context.rootId,
          resolved.absolutePath,
          resolved.normalized,
          depth,
          maxEntries
        );
        return textResult({
          basePath: resolved.normalized || '.',
          entries: result.entries,
          truncated: result.truncated,
        });
      } catch (error) {
        const message = error instanceof Error ? error.message : '';
        if (message === 'sensitive-path') {
          return errorResult('The requested path is excluded by Lingua’s secret-file policy.');
        }
        return errorResult('The requested project path is unavailable or not authorized.');
      }
    }
  );

  server.registerTool(
    'lingua_read_file',
    {
      title: 'Read a Lingua project file',
      description:
        'Read a byte-bounded UTF-8 slice. Offset and nextOffset are byte positions at code-point boundaries; maxBytes must fit at least one code point. Binary and known secret-bearing paths and symlink targets are refused.',
      inputSchema: z.object({
        path: z.string().min(1).max(MAX_RELATIVE_PATH_CHARS),
        offset: z.number().int().min(0).max(MAX_READ_OFFSET).default(0),
        maxBytes: z.number().int().min(1).max(MAX_READ_BYTES).default(DEFAULT_READ_BYTES),
      }),
      annotations: readOnlyAnnotations,
    },
    async ({ path: relativePath, offset, maxBytes }) => {
      context.onToolCall('lingua_read_file');
      let handle;
      try {
        const resolved = await resolveReadablePath(context.rootId, relativePath);
        const info = await stat(resolved.absolutePath);
        if (!info.isFile()) return errorResult('The requested project path is not a file.');
        if (offset > info.size)
          return errorResult('The requested offset is beyond the end of the file.');

        handle = await open(resolved.absolutePath, 'r');
        const requestedBytes = Math.min(maxBytes, Math.max(0, info.size - offset));
        const buffer = Buffer.alloc(requestedBytes);
        const { bytesRead } = await handle.read(buffer, 0, buffer.byteLength, offset);
        const bytes = buffer.subarray(0, bytesRead);
        if (bytes.includes(0)) return errorResult('Lingua refused to expose a binary file.');

        let content: string;
        try {
          // Streaming mode retains only a trailing incomplete code point when
          // more file bytes remain. At EOF, incomplete UTF-8 must still fail.
          content = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(
            bytes,
            { stream: offset + bytesRead < info.size }
          );
        } catch {
          return errorResult('The file is not valid UTF-8 at the requested byte offset. Start at a code-point boundary.');
        }
        const contentBytes = Buffer.byteLength(content, 'utf8');
        if (bytesRead > 0 && contentBytes === 0) {
          return errorResult('The byte budget cannot fit the next UTF-8 code point. Request at least 4 bytes.');
        }
        const nextOffset = offset + contentBytes;
        return textResult({
          path: resolved.normalized,
          content,
          offset,
          bytesRead: contentBytes,
          truncated: nextOffset < info.size,
          nextOffset: nextOffset < info.size ? nextOffset : null,
        });
      } catch (error) {
        const message = error instanceof Error ? error.message : '';
        if (message === 'sensitive-path') {
          return errorResult('The requested path is excluded by Lingua’s secret-file policy.');
        }
        return errorResult('The requested project file is unavailable or not authorized.');
      } finally {
        await handle?.close().catch(() => undefined);
      }
    }
  );

  server.registerTool(
    'lingua_search_project',
    {
      title: 'Search Lingua project text',
      description:
        'Search for a literal string in bounded UTF-8 project files. Results from known secret-bearing paths are omitted.',
      inputSchema: z.object({
        query: z.string().min(1).max(MAX_SEARCH_QUERY_CHARS),
        path: z.string().max(MAX_RELATIVE_PATH_CHARS).default(''),
        caseSensitive: z.boolean().default(false),
        maxResults: z.number().int().min(1).max(MAX_SEARCH_RESULTS).default(100),
      }),
      annotations: readOnlyAnnotations,
    },
    async ({ query, path: relativePath, caseSensitive, maxResults }) => {
      context.onToolCall('lingua_search_project');
      try {
        const resolved = await resolveReadablePath(context.rootId, relativePath);
        const info = await stat(resolved.absolutePath);
        if (!info.isDirectory())
          return errorResult('The requested project path is not a directory.');
        const { results, filesCapped, timedOut } = await searchProjectText({
          searchRootAbsolutePath: resolved.absolutePath,
          rootRelativePath: resolved.normalized,
          query,
          caseSensitive,
          maxMatchesPerFile: 20,
          maxTotalMatches: Math.min(MAX_SEARCH_RESULTS * 2, maxResults * 2),
          maxFileSize: 512 * 1024,
          maxFilesScanned: 5_000,
          shouldExcludeRelativePath: isLocalMcpSensitivePath,
        });
        const authorizedResults: typeof results = [];
        for (const result of results) {
          try {
            await resolveReadablePath(context.rootId, result.relativePath);
            authorizedResults.push(result);
          } catch {
            // A secret destination, revoked root or disappeared file must not
            // expose an already-collected match in the outgoing response.
          }
        }
        const safeResults = authorizedResults
          .flatMap(result =>
            result.matches.map(match => ({
              path: result.relativePath,
              line: match.line,
              column: match.column,
              preview: match.preview,
              matchStart: match.matchStart,
              matchEnd: match.matchEnd,
            }))
          )
          .slice(0, maxResults);
        return textResult({
          query,
          basePath: resolved.normalized || '.',
          matches: safeResults,
          truncated: safeResults.length === maxResults || filesCapped || timedOut,
        });
      } catch (error) {
        const message = error instanceof Error ? error.message : '';
        if (message === 'sensitive-path') {
          return errorResult('The requested path is excluded by Lingua’s secret-file policy.');
        }
        return errorResult('The requested project path is unavailable or not authorized.');
      }
    }
  );

  const queryWorkbench = context.queryWorkbench;
  if (!queryWorkbench) return;

  // Output names the project as <project> and the home folder as ~, so stack frames do not reveal host paths.
  async function workbenchPolicy(tabsOrTab?: unknown): Promise<WorkbenchPolicy | null> {
    const root = await resolveCapabilityPath(context.rootId, '', 'read');
    if (!root.ok) return null;
    const home = os.homedir();
    const homeReal = await realpath(home).catch(() => home);
    const hostPaths: Array<{ from: string; to: string }> = [
      { from: home, to: '~' },
      ...(homeReal !== home ? [{ from: homeReal, to: '~' }] : []),
      { from: root.rootPath, to: '<project>' },
      ...(root.absolutePath !== root.rootPath ? [{ from: root.absolutePath, to: '<project>' }] : []),
    ];
    // Any tab or test case claiming a project file is verified against resolveReadablePath; non-sensitive rejections fail closed as outside-project.
    const sensitiveFiles = new Set<string>();
    const outsideFiles = new Set<string>();
    const seenCandidates = new Set<string>();
    const candidates = Array.isArray(tabsOrTab) ? tabsOrTab : tabsOrTab ? [tabsOrTab] : [];
    for (const candidate of candidates) {
      const wire = candidate as { file?: unknown; rootId?: unknown } | undefined;
      if (typeof wire?.file === 'string' && wire.rootId === context.rootId) {
        if (seenCandidates.has(wire.file)) continue;
        seenCandidates.add(wire.file);
        if (path.isAbsolute(wire.file) || /^[a-zA-Z]:/.test(wire.file)) {
          outsideFiles.add(wire.file);
          continue;
        }
        try {
          await resolveReadablePath(context.rootId, wire.file);
        } catch (error) {
          if (error instanceof Error && error.message === 'sensitive-path') {
            sensitiveFiles.add(wire.file);
          } else {
            outsideFiles.add(wire.file);
          }
        }
      }
    }
    return {
      rootId: context.rootId,
      isSensitivePath: relativePath => sensitiveFiles.has(relativePath) || isLocalMcpSensitivePath(relativePath),
      isOutsideProject: relativePath => outsideFiles.has(relativePath),
      hostPaths,
    };
  }
  const unavailable = 'Lingua could not read its window right now. Ask the user to keep Lingua open and try again.';
  const revoked = 'The approved Lingua project is no longer available.';

  server.registerTool(
    'lingua_workbench',
    {
      title: 'Lingua open tabs',
      description:
        'List the tabs open in Lingua right now: scratchpads and unsaved buffers that exist only in the app, project files, notebooks, and SQL/HTTP workspaces, with which one is active and how its latest run ended. Use it when the user refers to code, output or an error they see in Lingua, then read the tab with lingua_read_tab.',
      annotations: { ...readOnlyAnnotations, idempotentHint: false },
    },
    async () => {
      context.onToolCall('lingua_workbench');
      const answer = await queryWorkbench({ kind: 'tabs' });
      if (context.isServerActive && !context.isServerActive()) return errorResult(unavailable);
      if (!answer.ok || !('tabs' in answer)) return errorResult(unavailable);
      const policy = await workbenchPolicy(answer.tabs);
      if (!policy) return errorResult(revoked);
      return textResult(sanitizeWorkbenchTabs(answer.tabs, policy, answer.tests));
    }
  );

  server.registerTool(
    'lingua_read_tab',
    {
      title: 'Read a Lingua tab and its latest run',
      description:
        'Read one Lingua tab as the user sees it: active tab by default (omit tabId), returning paused debugger frame, last run outcome (stale flag, error, diagnostics, console, inline values), recorded timeline window, SQL/HTTP workspace summary, stdin/args, and current buffer or notebook cells. Pass sections (e.g. ["run","input","debug","timeline","workspace"]) or startLine/endLine to slice large buffers and save tokens. Secrets in code, locals, and output are replaced with <redacted>.',
      inputSchema: z.object({
        tabId: z.string().min(1).max(200).optional(),
        sections: z
          .array(z.enum(['run', 'input', 'content', 'notebookCells', 'debug', 'timeline', 'workspace']))
          .min(1)
          .max(7)
          .optional(),
        startLine: z.number().int().min(1).max(100_000).optional(),
        endLine: z.number().int().min(1).max(100_000).optional(),
      }),
      annotations: { ...readOnlyAnnotations, idempotentHint: false },
    },
    async ({ tabId, sections, startLine, endLine }) => {
      context.onToolCall('lingua_read_tab');
      if (startLine !== undefined && endLine !== undefined && endLine < startLine) {
        return errorResult('endLine must be greater than or equal to startLine.');
      }
      const answer = await queryWorkbench({ kind: 'tab', ...(tabId ? { tabId } : {}) });
      if (context.isServerActive && !context.isServerActive()) return errorResult(unavailable);
      if (!answer.ok) {
        return errorResult(answer.reason === 'no-tab' ? 'No such tab is open in Lingua. List tabs with lingua_workbench.' : unavailable);
      }
      if (!('tab' in answer)) return errorResult(unavailable);
      const policy = await workbenchPolicy(answer.tab);
      if (!policy) return errorResult(revoked);
      const sanitized = sanitizeWorkbenchTab(answer.tab, policy, {
        ...(sections ? { sections } : {}),
        ...(startLine !== undefined ? { startLine } : {}),
        ...(endLine !== undefined ? { endLine } : {}),
      });
      if (!sanitized) return errorResult(unavailable);
      return textResult(sanitized);
    }
  );

  server.registerTool(
    'lingua_tests',
    {
      title: 'Lingua project test results',
      description:
        'Read the project test runner state and assertions already collected in Lingua (status, framework, pass/fail/skip counts, and failing cases with file, line, message, expected and received). Defaults to failing cases to save tokens.',
      inputSchema: z.object({
        status: z.enum(['failed', 'passed', 'skipped', 'all']).default('failed'),
        file: z.string().min(1).max(500).optional(),
        includeOutput: z.boolean().default(false),
        maxCases: z.number().int().min(1).max(200).default(50),
      }),
      annotations: { ...readOnlyAnnotations, idempotentHint: false },
    },
    async ({ status, file, includeOutput, maxCases }) => {
      context.onToolCall('lingua_tests');
      const answer = await queryWorkbench({ kind: 'tests' });
      if (context.isServerActive && !context.isServerActive()) return errorResult(unavailable);
      if (!answer.ok || !('tests' in answer)) return errorResult(unavailable);
      const testPathCandidates: Array<{ file: string; rootId: string }> = [];
      const rawTests = answer.tests as {
        rootId?: unknown;
        cases?: unknown;
        focusedFailure?: unknown;
      };
      if (rawTests && typeof rawTests === 'object' && rawTests.rootId === context.rootId) {
        if (Array.isArray(rawTests.cases)) {
          for (const rawCase of rawTests.cases) {
            if (!rawCase || typeof rawCase !== 'object') continue;
            const c = rawCase as { file?: unknown; failureFile?: unknown };
            if (typeof c.file === 'string' && c.file.trim().length > 0) {
              testPathCandidates.push({ file: c.file, rootId: context.rootId });
            }
            if (typeof c.failureFile === 'string' && c.failureFile.trim().length > 0) {
              testPathCandidates.push({ file: c.failureFile, rootId: context.rootId });
            }
          }
        }
        const focused = rawTests.focusedFailure as { file?: unknown } | undefined;
        if (focused && typeof focused === 'object' && typeof focused.file === 'string' && focused.file.trim().length > 0) {
          testPathCandidates.push({ file: focused.file, rootId: context.rootId });
        }
      }
      const policy = await workbenchPolicy(testPathCandidates);
      if (!policy) return errorResult(revoked);
      return textResult(
        sanitizeWorkbenchTests(answer.tests, policy, {
          status,
          ...(file !== undefined ? { file } : {}),
          includeOutput,
          maxCases,
        })
      );
    }
  );
}
