import { randomUUID } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { open, readdir, stat } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import path from 'node:path';
import { McpServer } from '@modelcontextprotocol/server';
import * as z from 'zod/v4';
import {
  DEFAULT_LOCAL_MCP_CAPABILITIES,
  type LocalMcpCapabilities,
  type LocalMcpToolName,
} from '../shared/localMcp';
import { MAX_REGRESSION_SUITE_BYTES } from '../shared/capsuleRegressionSuite';
import {
  capsuleWasmVerificationRefusal,
  compareCapsuleWasmOutput,
  sandboxTargetForCapsule,
} from '../shared/capsuleVerification';
import { computeContentHash } from '../shared/contentHash';
import { MAX_CAPSULE_BYTES, parseRunCapsule } from '../shared/runCapsule';
import { CLI_SOURCE_EXTENSIONS } from '../shared/sourceExtensions';
import { truncateUtf8 } from '../shared/utf8';
import { resolveCapabilityPath } from './ipc/projectCapabilities';
import { searchProjectText } from './ipc/fs/projectTextSearch';
import { shouldHide } from './ipc/fs/fsShared';
import type { LocalMcpApprovalBroker, LocalMcpPrivilegedDenial } from './localMcpApproval';
import {
  DEFAULT_MCP_SQL_MAX_ROWS,
  DEFAULT_MCP_SQL_TIMEOUT_MS,
  executeLocalMcpSql,
  MAX_MCP_SQL_CHARS,
  MAX_MCP_SQL_ROWS,
  MAX_MCP_SQL_TIMEOUT_MS,
  prepareLocalMcpSql,
  sanitizeSqlErrorMessage,
} from './localMcpSql';
import type { SqlDbService } from './sqlDbService';
import type { SqlLocalService } from './sqlLocal/service';

const MAX_RELATIVE_PATH_CHARS = 4_096;
const MAX_READ_BYTES = 512 * 1024;
const DEFAULT_READ_BYTES = 128 * 1024;
const MAX_READ_OFFSET = 128 * 1024 * 1024;
const MAX_TREE_DEPTH = 6;
const MAX_TREE_ENTRIES = 500;
const MAX_SEARCH_QUERY_CHARS = 256;
const MAX_SEARCH_RESULTS = 250;
const MAX_CAPSULE_PREVIEW_BYTES = 8 * 1024;
const DEFAULT_CAPSULE_TIMEOUT_MS = 15_000;
const MAX_CAPSULE_TIMEOUT_MS = 30_000;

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
  readonly ownerId?: number;
  readonly projectName: string;
  readonly appVersion: string;
  readonly capabilities?: LocalMcpCapabilities;
  readonly broker?: LocalMcpApprovalBroker;
  readonly isServerActive?: () => boolean;
  readonly getSqlDbService?: () => SqlDbService | null;
  readonly getSqlLocalService?: () => SqlLocalService | null;
  readonly getUserDataDir?: () => string | null;
  readonly onToolCall: (name: LocalMcpToolName) => void;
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
    .map((segment) => segment.toLowerCase());
  if (segments.some((segment) => SECRET_DIRECTORIES.has(segment))) return true;
  const name = segments.at(-1) ?? '';
  if (SECRET_FILE_NAMES.has(name)) return true;
  if (name === '.env' || name.startsWith('.env.')) return true;
  if (name === 'secrets' || name.startsWith('secrets.')) return true;
  return SECRET_EXTENSIONS.has(path.extname(name));
}

function textResult(value: unknown) {
  return {
    content: [{ type: 'text' as const, text: JSON.stringify(value, null, 2) }],
    structuredContent: value as Record<string, unknown>,
  };
}

function errorResult(message: string) {
  return {
    content: [{ type: 'text' as const, text: message }],
    isError: true as const,
  };
}

function denialResult(denial: LocalMcpPrivilegedDenial) {
  return {
    content: [{ type: 'text' as const, text: JSON.stringify(denial, null, 2) }],
    structuredContent: denial as unknown as Record<string, unknown>,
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
  return { ...resolution, normalized, canonicalRootPath: root.absolutePath };
}

/** Reads a regular UTF-8 file up to `maxBytes` via streaming chunks (never trusting `stat.size` alone). */
async function readBoundedUtf8File(
  absolutePath: string,
  maxBytes: number
): Promise<{ ok: true; content: string; bytes: number } | { ok: false; reason: string }> {
  let handle;
  try {
    const info = await stat(absolutePath);
    if (!info.isFile()) return { ok: false, reason: 'not-a-file' };
    if (info.size > maxBytes) return { ok: false, reason: 'file-too-large' };

    handle = await open(absolutePath, 'r');
    const chunks: Buffer[] = [];
    let total = 0;
    const scratch = Buffer.allocUnsafe(64 * 1024);
    while (true) {
      const { bytesRead } = await handle.read(scratch, 0, scratch.byteLength, null);
      if (bytesRead === 0) break;
      total += bytesRead;
      if (total > maxBytes) return { ok: false, reason: 'file-too-large' };
      const slice = Buffer.from(scratch.subarray(0, bytesRead));
      if (slice.includes(0)) return { ok: false, reason: 'binary-file' };
      chunks.push(slice);
    }
    const combined = chunks.length === 1 ? chunks[0]! : Buffer.concat(chunks, total);
    try {
      const content = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(combined);
      return { ok: true, content, bytes: total };
    } catch {
      return { ok: false, reason: 'invalid-utf8' };
    }
  } finally {
    await handle?.close().catch(() => undefined);
  }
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
  const capabilities = context.capabilities ?? DEFAULT_LOCAL_MCP_CAPABILITIES;
  const anyOptIn = capabilities.verifyCapsule || capabilities.runSqlReadonly;
  const isServerActive = context.isServerActive ?? (() => true);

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
      description: anyOptIn
        ? 'Describe the project approved in Lingua and the exact active MCP capability surface. Does not reveal the host path or authorization token.'
        : 'Describe the project approved in Lingua and the exact read-only MCP capability surface. Does not reveal the host path or authorization token.',
      annotations: readOnlyAnnotations,
    },
    async () => {
      context.onToolCall('lingua_project_info');
      const root = await resolveCapabilityPath(context.rootId, '', 'read');
      if (!root.ok) return errorResult('The approved Lingua project is no longer available.');
      const capabilityList = [
        'project-info',
        'list-files',
        'read-text-file',
        'literal-search',
        ...(capabilities.verifyCapsule ? ['verify-capsule'] : []),
        ...(capabilities.runSqlReadonly ? ['run-sql-readonly'] : []),
      ];
      const exclusions = anyOptIn
        ? [
            'writes',
            'host-process-execution',
            ...(capabilities.verifyCapsule ? [] : ['execution']),
            'network',
            'known-secret-files',
            'binary-files',
          ]
        : ['writes', 'execution', 'network', 'known-secret-files', 'binary-files'];
      return textResult({
        projectName: context.projectName,
        server: { name: 'Lingua', version: context.appVersion },
        access: anyOptIn ? 'read-only-with-confirmed-tools' : 'read-only',
        capabilities: capabilityList,
        exclusions,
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
          content = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes, {
            stream: offset + bytesRead < info.size,
          });
        } catch {
          return errorResult(
            'The file is not valid UTF-8 at the requested byte offset. Start at a code-point boundary.'
          );
        }
        const contentBytes = Buffer.byteLength(content, 'utf8');
        if (bytesRead > 0 && contentBytes === 0) {
          return errorResult(
            'The byte budget cannot fit the next UTF-8 code point. Request at least 4 bytes.'
          );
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
          .flatMap((result) =>
            result.matches.map((match) => ({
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

  if (capabilities.verifyCapsule) {
    server.registerTool(
      'lingua_verify_capsule',
      {
        title: 'Verify a Lingua run capsule in sandbox',
        description:
          'Re-run a JavaScript, TypeScript, or Python (Pyodide) run capsule in an isolated no-network renderer sandbox after explicit in-app confirmation, and compare against its recorded baseline.',
        inputSchema: z.object({
          path: z.string().min(1).max(MAX_RELATIVE_PATH_CHARS),
          targetPath: z.string().min(1).max(MAX_RELATIVE_PATH_CHARS).optional(),
          timeoutMs: z
            .number()
            .int()
            .min(1_000)
            .max(MAX_CAPSULE_TIMEOUT_MS)
            .default(DEFAULT_CAPSULE_TIMEOUT_MS),
        }),
        annotations: {
          readOnlyHint: true,
          destructiveHint: false,
          idempotentHint: false,
          openWorldHint: false,
        },
      },
      async ({ path: capsuleRelativePath, targetPath, timeoutMs }, ctx) => {
        context.onToolCall('lingua_verify_capsule');
        if (!isServerActive() || !capabilities.verifyCapsule || !context.broker) {
          return denialResult({
            ok: false,
            denied: true,
            reason: 'capability-disabled',
            tool: 'lingua_verify_capsule',
            message: 'Capsule verification is not enabled for the active MCP server.',
          });
        }

        let capsulePathNormalized: string;
        let rawCapsuleJson: string;
        try {
          const resolvedCapsule = await resolveReadablePath(context.rootId, capsuleRelativePath);
          capsulePathNormalized = resolvedCapsule.normalized;
          const read = await readBoundedUtf8File(resolvedCapsule.absolutePath, MAX_CAPSULE_BYTES);
          if (!read.ok) {
            return errorResult(
              read.reason === 'file-too-large'
                ? 'The requested capsule exceeds Lingua’s maximum capsule size.'
                : 'The requested capsule file could not be read as UTF-8 text.'
            );
          }
          rawCapsuleJson = read.content;
        } catch (error) {
          const message = error instanceof Error ? error.message : '';
          if (message === 'sensitive-path') {
            return errorResult('The requested path is excluded by Lingua’s secret-file policy.');
          }
          return errorResult('The requested capsule file is unavailable or not authorized.');
        }

        const parsed = parseRunCapsule(rawCapsuleJson);
        if (!parsed.ok) {
          return errorResult(
            `The requested file is not a valid Lingua run capsule (${parsed.reason}).`
          );
        }
        const capsule = parsed.value;
        const actualHash = await computeContentHash(capsule.source.content);
        if (actualHash !== capsule.source.contentHash) {
          return errorResult(
            'The capsule source content hash does not match its recorded SHA-256 digest.'
          );
        }

        const refusal = capsuleWasmVerificationRefusal(capsule);
        const sandboxTarget = sandboxTargetForCapsule(capsule);
        if (refusal || !sandboxTarget) {
          return errorResult(
            `This capsule cannot be verified in Lingua’s isolated WASM/Worker sandbox (${refusal ?? 'unsupported-sandbox-runtime'}).`
          );
        }

        // Pin exact source bytes BEFORE asking for user approval to prevent TOCTOU.
        let pinnedSource = capsule.source.content;
        let targetPathNormalized: string | undefined;
        if (targetPath !== undefined) {
          try {
            const resolvedTarget = await resolveReadablePath(context.rootId, targetPath);
            targetPathNormalized = resolvedTarget.normalized;
            const ext = path.extname(resolvedTarget.absolutePath).toLowerCase();
            const allowedExts = CLI_SOURCE_EXTENSIONS[sandboxTarget.language] ?? [];
            if (!allowedExts.includes(ext)) {
              return errorResult(
                `Target file extension "${ext || '(none)'}" does not match capsule language "${sandboxTarget.language}".`
              );
            }
            const readTarget = await readBoundedUtf8File(
              resolvedTarget.absolutePath,
              MAX_REGRESSION_SUITE_BYTES
            );
            if (!readTarget.ok) {
              return errorResult(
                readTarget.reason === 'file-too-large'
                  ? 'The target source file exceeds the maximum allowed size.'
                  : 'The target source file could not be read as UTF-8 text.'
              );
            }
            pinnedSource = readTarget.content;
          } catch (error) {
            const message = error instanceof Error ? error.message : '';
            if (message === 'sensitive-path') {
              return errorResult(
                'The requested target path is excluded by Lingua’s secret-file policy.'
              );
            }
            return errorResult('The requested target file is unavailable or not authorized.');
          }
        }

        const sourceBytes = Buffer.byteLength(pinnedSource, 'utf8');
        const sourceSha256 = await computeContentHash(pinnedSource);
        const sourceTruncated = sourceBytes > MAX_CAPSULE_PREVIEW_BYTES;
        const sourcePreview = sourceTruncated
          ? truncateUtf8(pinnedSource, MAX_CAPSULE_PREVIEW_BYTES)
          : pinnedSource;

        const callOutcome = await context.broker.runPrivilegedCall({
          tool: 'lingua_verify_capsule',
          preview: {
            tool: 'lingua_verify_capsule',
            capsulePath: capsulePathNormalized,
            ...(targetPathNormalized !== undefined ? { targetPath: targetPathNormalized } : {}),
            language: sandboxTarget.language,
            runtime: sandboxTarget.runtime,
            timeoutMs,
            sourcePreview,
            sourceBytes,
            sourceSha256,
            sourceTruncated,
          },
          signal: ctx.mcpReq.signal,
          executionTimeoutMs: timeoutMs,
          onApproved: async (approvedCtx) => {
            // Post-approval recheck: server identity, capability, and live root capability.
            if (!isServerActive() || !capabilities.verifyCapsule) {
              return denialResult({
                ok: false,
                denied: true,
                reason: 'cancelled',
                tool: 'lingua_verify_capsule',
                message: 'The local MCP server stopped before execution started.',
              });
            }
            const liveRoot = await resolveCapabilityPath(context.rootId, '', 'read');
            if (!liveRoot.ok) {
              return denialResult({
                ok: false,
                denied: true,
                reason: 'cancelled',
                tool: 'lingua_verify_capsule',
                message: 'The approved project capability was revoked before execution.',
              });
            }

            const effectiveTimeout = Math.min(timeoutMs, Math.max(100, approvedCtx.remainingMs()));
            const actual = await approvedCtx.executeCapsuleInRenderer({
              runId: randomUUID(),
              language: sandboxTarget.language,
              source: pinnedSource,
              ...(capsule.input.stdin !== undefined ? { stdin: capsule.input.stdin } : {}),
              timeoutMs: effectiveTimeout,
            });

            const comparison = compareCapsuleWasmOutput(capsule, actual, {
              ignoreLineNumbers: targetPathNormalized !== undefined,
            });

            return textResult({
              verdict: comparison.verdict,
              matches: comparison.matches,
              ...(comparison.reason ? { reason: comparison.reason } : {}),
              capsulePath: capsulePathNormalized,
              ...(targetPathNormalized !== undefined ? { targetPath: targetPathNormalized } : {}),
              language: sandboxTarget.language,
              runtime: sandboxTarget.runtime,
              status: actual.status,
              durationMs: actual.durationMs,
              comparison: {
                status: comparison.status,
                stdout: comparison.stdout,
                stderr: comparison.stderr,
                lineResults: comparison.lineResults,
                richOutputs: comparison.richOutputs,
              },
              ...(typeof actual.errorMessage === 'string' && actual.errorMessage.length > 0
                ? { errorMessage: sanitizeSqlErrorMessage(actual.errorMessage) }
                : {}),
              ...(actual.truncated ? { truncated: true } : {}),
            });
          },
        });

        if (!callOutcome.ok) return denialResult(callOutcome.denial);
        return callOutcome.value;
      }
    );
  }

  if (capabilities.runSqlReadonly) {
    server.registerTool(
      'lingua_run_sql_readonly',
      {
        title: 'Run read-only SQL query',
        description:
          'Execute a single bounded read-only SELECT/WITH SQL query against a saved Lingua connection or the open Local DuckDB session after explicit in-app confirmation.',
        inputSchema: z.object({
          sql: z.string().min(1).max(MAX_MCP_SQL_CHARS),
          connection: z.string().min(1).max(256).optional(),
          maxRows: z.number().int().min(1).max(MAX_MCP_SQL_ROWS).default(DEFAULT_MCP_SQL_MAX_ROWS),
          timeoutMs: z
            .number()
            .int()
            .min(500)
            .max(MAX_MCP_SQL_TIMEOUT_MS)
            .default(DEFAULT_MCP_SQL_TIMEOUT_MS),
        }),
        annotations: {
          readOnlyHint: true,
          destructiveHint: false,
          idempotentHint: false,
          openWorldHint: true,
        },
      },
      async ({ sql, connection, maxRows, timeoutMs }, ctx) => {
        context.onToolCall('lingua_run_sql_readonly');
        if (!isServerActive() || !capabilities.runSqlReadonly || !context.broker) {
          return denialResult({
            ok: false,
            denied: true,
            reason: 'capability-disabled',
            tool: 'lingua_run_sql_readonly',
            message: 'Read-only SQL execution is not enabled for the active MCP server.',
          });
        }

        const liveRootBefore = await resolveCapabilityPath(context.rootId, '', 'read');
        if (!liveRootBefore.ok) {
          return errorResult('The approved Lingua project is no longer available.');
        }

        const ownerId = context.ownerId ?? 0;
        const prepared = await prepareLocalMcpSql({
          sql,
          ...(connection !== undefined ? { connection } : {}),
          maxRows,
          timeoutMs,
          ownerId,
          sqlDbService: context.getSqlDbService?.() ?? null,
          sqlLocalService: context.getSqlLocalService?.() ?? null,
        });
        if (!prepared.ok) {
          return errorResult(prepared.message);
        }

        const callOutcome = await context.broker.runPrivilegedCall({
          tool: 'lingua_run_sql_readonly',
          preview: prepared.preview,
          signal: ctx.mcpReq.signal,
          executionTimeoutMs: prepared.plan.timeoutMs,
          onApproved: async (approvedCtx) => {
            if (!isServerActive() || !capabilities.runSqlReadonly) {
              return denialResult({
                ok: false,
                denied: true,
                reason: 'cancelled',
                tool: 'lingua_run_sql_readonly',
                message: 'The local MCP server stopped before execution started.',
              });
            }
            const liveRootAfter = await resolveCapabilityPath(context.rootId, '', 'read');
            if (!liveRootAfter.ok) {
              return denialResult({
                ok: false,
                denied: true,
                reason: 'cancelled',
                tool: 'lingua_run_sql_readonly',
                message: 'The approved project capability was revoked before execution.',
              });
            }

            const tmpDir = tmpdir();
            let realTmpDir: string | null = null;
            try {
              const resolved = realpathSync(tmpDir);
              if (resolved !== tmpDir) realTmpDir = resolved;
            } catch {
              // Ignore when tmpdir cannot be resolved.
            }
            const result = await executeLocalMcpSql({
              plan: prepared.plan,
              ownerId,
              signal: approvedCtx.signal,
              remainingMs: approvedCtx.remainingMs,
              sqlDbService: context.getSqlDbService?.() ?? null,
              sqlLocalService: context.getSqlLocalService?.() ?? null,
              localPrefixes: [
                homedir(),
                tmpDir,
                realTmpDir,
                context.getUserDataDir?.(),
                liveRootAfter.absolutePath,
              ],
            });
            if (!result.ok) {
              return errorResult(result.message);
            }
            return textResult({
              target: result.target,
              engine: result.engine,
              columns: result.columns,
              rows: result.rows,
              rowCount: result.rowCount,
              truncated: result.truncated,
              ...(result.redacted ? { redacted: true } : {}),
              durationMs: result.durationMs,
            });
          },
        });

        if (!callOutcome.ok) return denialResult(callOutcome.denial);
        return callOutcome.value;
      }
    );
  }
}
