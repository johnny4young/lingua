// SPDX-License-Identifier: MIT
/**
 * `lingua project check [<dir>] [--json] [--quiet]`
 *
 * Validates `.lingua/http/*.json` and `.lingua/sql/*.sql` in a workspace with
 * the exact same parsers the desktop/web app uses, reporting invalid files,
 * degraded HTTP requests (whose optional blocks the app would silently drop),
 * and literal-secret warnings so agents can fix artifacts before handing them
 * off to a human.
 *
 * Exit contract:
 *   - `0` — every file is `ok` (including when secret-literal warnings exist).
 *   - `1` — directory unreadable, or at least one file is `invalid` or `degraded`.
 */

import { readdir, readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import {
  detectProjectHttpSecretLiterals,
  detectProjectSqlSecretLiterals,
  parseProjectHttpRequestWithDiagnostics,
  parseProjectSqlQuery,
  PROJECT_LINGUA_HTTP_DIR,
  PROJECT_LINGUA_SQL_DIR,
} from '../../shared/projectLinguaSync';
import type { CliColorMode } from '../commandModel';
import { CLI_EXIT_CODES, type CliExitCode } from '../exit-codes';
import type { CliIo } from '../io';
import {
  emitCliFailure,
  neutralizeControlCharacters,
  renderCliNotice,
  renderCliSuccess,
} from '../presentation';

export interface ProjectCheckArgs {
  readonly directory?: string;
  readonly json: boolean;
  readonly quiet: boolean;
  readonly color?: CliColorMode;
}

export type ProjectArtifactKind = 'http' | 'sql';
export type ProjectArtifactStatus = 'ok' | 'degraded' | 'invalid';

export interface ProjectCheckWarning {
  readonly code: 'secret-literal';
  readonly detail: string;
}

export interface ProjectCheckFileReport {
  readonly path: string;
  readonly kind: ProjectArtifactKind;
  readonly status: ProjectArtifactStatus;
  readonly error?: string;
  readonly dropped?: readonly string[];
  readonly warnings: readonly ProjectCheckWarning[];
}

export interface ProjectCheckReport {
  readonly ok: boolean;
  readonly root: string;
  readonly summary: {
    readonly total: number;
    readonly ok: number;
    readonly degraded: number;
    readonly invalid: number;
    readonly warnings: number;
  };
  readonly files: readonly ProjectCheckFileReport[];
}

function isEnoent(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    (error as { code?: unknown }).code === 'ENOENT'
  );
}

async function listArtifactFiles(
  rootDir: string,
  subDir: string,
  extension: string
): Promise<string[] | null> {
  const dirPath = path.join(rootDir, subDir);
  try {
    const entries = await readdir(dirPath, { withFileTypes: true });
    const matched: string[] = [];
    for (const entry of entries) {
      if (!entry.name.toLowerCase().endsWith(extension)) continue;
      if (entry.isDirectory()) continue;
      if (entry.isFile()) {
        matched.push(entry.name);
        continue;
      }
      if (entry.isSymbolicLink()) {
        try {
          const target = await stat(path.join(dirPath, entry.name));
          if (!target.isDirectory()) matched.push(entry.name);
        } catch {
          // Keep broken symlinks in the scan so readFile surfaces them as invalid.
          matched.push(entry.name);
        }
      }
    }
    return matched.sort((a, b) => a.localeCompare(b));
  } catch (error) {
    if (isEnoent(error)) return null;
    throw error;
  }
}

export async function runProjectCheckCommand(
  args: ProjectCheckArgs,
  io: CliIo
): Promise<CliExitCode> {
  const rootDir = path.resolve(args.directory ?? '.');

  try {
    const info = await stat(rootDir);
    if (!info.isDirectory()) {
      emitCliFailure(io, args, {
        label: 'lingua project check',
        reason: 'not-a-directory',
        detail: `Target "${args.directory ?? '.'}" is not a directory.`,
      });
      return CLI_EXIT_CODES.userInputError;
    }
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    emitCliFailure(io, args, {
      label: 'lingua project check',
      reason: 'directory-unreadable',
      detail: `Failed to access "${args.directory ?? '.'}": ${detail}`,
    });
    return CLI_EXIT_CODES.userInputError;
  }

  let httpFiles: string[] | null;
  let sqlFiles: string[] | null;
  try {
    httpFiles = await listArtifactFiles(rootDir, PROJECT_LINGUA_HTTP_DIR, '.json');
    sqlFiles = await listArtifactFiles(rootDir, PROJECT_LINGUA_SQL_DIR, '.sql');
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    emitCliFailure(io, args, {
      label: 'lingua project check',
      reason: 'directory-unreadable',
      detail: `Failed to scan .lingua/ folders: ${detail}`,
    });
    return CLI_EXIT_CODES.userInputError;
  }

  const files: ProjectCheckFileReport[] = [];

  for (const name of httpFiles ?? []) {
    const relPath = `${PROJECT_LINGUA_HTTP_DIR}/${name}`;
    const absPath = path.join(rootDir, PROJECT_LINGUA_HTTP_DIR, name);
    let raw: string;
    try {
      raw = await readFile(absPath, 'utf8');
    } catch (error) {
      files.push({
        path: relPath,
        kind: 'http',
        status: 'invalid',
        error: `Failed to read file: ${error instanceof Error ? error.message : String(error)}`,
        warnings: [],
      });
      continue;
    }
    const fallback = name.replace(/\.json$/i, '');
    const parsed = parseProjectHttpRequestWithDiagnostics(raw, fallback, () => 'check');
    const warnings: ProjectCheckWarning[] = detectProjectHttpSecretLiterals(raw).map((detail) => ({
      code: 'secret-literal',
      detail,
    }));
    if (!parsed.request) {
      files.push({
        path: relPath,
        kind: 'http',
        status: 'invalid',
        error: parsed.error ?? 'Invalid HTTP request definition',
        warnings,
      });
    } else if (parsed.dropped.length > 0) {
      files.push({
        path: relPath,
        kind: 'http',
        status: 'degraded',
        dropped: parsed.dropped,
        error: `Invalid optional fields would be dropped on import: ${parsed.dropped.join(', ')}`,
        warnings,
      });
    } else {
      files.push({
        path: relPath,
        kind: 'http',
        status: 'ok',
        warnings,
      });
    }
  }

  for (const name of sqlFiles ?? []) {
    const relPath = `${PROJECT_LINGUA_SQL_DIR}/${name}`;
    const absPath = path.join(rootDir, PROJECT_LINGUA_SQL_DIR, name);
    let raw: string;
    try {
      raw = await readFile(absPath, 'utf8');
    } catch (error) {
      files.push({
        path: relPath,
        kind: 'sql',
        status: 'invalid',
        error: `Failed to read file: ${error instanceof Error ? error.message : String(error)}`,
        warnings: [],
      });
      continue;
    }
    const fallback = name.replace(/\.sql$/i, '');
    const parsed = parseProjectSqlQuery(raw, fallback);
    const warnings: ProjectCheckWarning[] = detectProjectSqlSecretLiterals(raw).map((detail) => ({
      code: 'secret-literal',
      detail,
    }));
    if (!parsed) {
      files.push({
        path: relPath,
        kind: 'sql',
        status: 'invalid',
        error: 'SQL file contains no query statement',
        warnings,
      });
    } else {
      files.push({
        path: relPath,
        kind: 'sql',
        status: 'ok',
        warnings,
      });
    }
  }

  const okCount = files.filter((file) => file.status === 'ok').length;
  const degradedCount = files.filter((file) => file.status === 'degraded').length;
  const invalidCount = files.filter((file) => file.status === 'invalid').length;
  const warningCount = files.reduce((sum, file) => sum + file.warnings.length, 0);
  const ok = invalidCount === 0 && degradedCount === 0;

  const report: ProjectCheckReport = {
    ok,
    root: rootDir,
    summary: {
      total: files.length,
      ok: okCount,
      degraded: degradedCount,
      invalid: invalidCount,
      warnings: warningCount,
    },
    files,
  };

  if (args.json) {
    io.writeStdout(`${JSON.stringify(report, null, 2)}\n`);
    return ok ? CLI_EXIT_CODES.ok : CLI_EXIT_CODES.userInputError;
  }

  if (!args.quiet) {
    if (files.length === 0) {
      io.writeStdout('No .lingua/http/*.json or .lingua/sql/*.sql files found.\n');
    } else {
      for (const file of files) {
        const safePath = neutralizeControlCharacters(file.path);
        const safeError = file.error ? `: ${neutralizeControlCharacters(file.error)}` : '';
        if (file.status === 'ok') {
          io.writeStdout(`${renderCliSuccess(io, args.color, 'ok')}       ${safePath}\n`);
        } else {
          io.writeStderr(
            `${renderCliNotice(io, args.color, file.status.padEnd(8, ' '))} ${safePath}${safeError}\n`
          );
        }
        for (const warning of file.warnings) {
          io.writeStderr(
            `  ${renderCliNotice(io, args.color, `warn[${warning.code}]`)} ${neutralizeControlCharacters(warning.detail)}\n`
          );
        }
      }
      io.writeStdout(
        `Checked ${files.length} file(s): ${okCount} ok, ${degradedCount} degraded, ${invalidCount} invalid, ${warningCount} warning(s).\n`
      );
    }
  }

  return ok ? CLI_EXIT_CODES.ok : CLI_EXIT_CODES.userInputError;
}
