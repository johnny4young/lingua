// SPDX-License-Identifier: MIT
/**
 * Pure builder turning an imported Val Town HTTP val preview into a local
 * `ProjectTemplateV1` ready to scaffold with `useProjectTemplateScaffolder`.
 *
 * Keeps zero renderer imports so shared unit tests (and `typecheck:tests`)
 * cover permission-flag generation, candidate selection, and wrapper output
 * directly.
 */

import { parseProjectTemplate, type ProjectTemplateV1 } from '../projectTemplate';
import {
  stripValTownJsCommentsAndStrings,
  VALID_VAL_TOWN_ENV_KEY_PATTERN,
  type ValTownImporterPreview,
  type ValTownParsedVal,
} from './valTownImporter';

export interface ValTownHttpProjectPlan {
  readonly template: ProjectTemplateV1;
  readonly needsLoopbackHostEdit: boolean;
  readonly skippedHttpValCount: number;
  readonly omittedFileCount: number;
}

const DENO_HTTP_VAL_TEMPLATE_ID = 'deno-http-val';
const DENO_HTTP_VAL_LABEL_KEY = 'emptyState.projectTemplates.denoHttpVal.label';
const DENO_HTTP_VAL_DESCRIPTION_KEY = 'emptyState.projectTemplates.denoHttpVal.description';
const DENO_HTTP_VAL_RUN_COMMAND = 'deno task start';
const DENO_HTTP_VAL_LICENSE = 'MIT';
const DENO_HTTP_VAL_GITIGNORE = `# SPDX-License-Identifier: MIT
.env
.env.local
*.log
`;

const PREFERRED_ENTRY_BASENAME_PATTERN = /^(?:index|main|http)\.(?:ts|tsx|mts|js|jsx|mjs)$/iu;
const DIRECT_SERVE_CALL_PATTERN = /\bDeno\.(?:serve|listen|listenTls)\s*\(/gu;
const LOOPBACK_HOSTNAME_OPTION_PATTERN =
  /(?:^|[{,\s])(?:['"]?hostname['"]?)\s*:\s*(['"`])127\.0\.0\.1\1(?=\s*[,}\r\n])/u;
const WINDOWS_RESERVED_SEGMENT_PATTERN = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/iu;

function hasSafeWindowsSegments(relPath: string): boolean {
  for (const seg of relPath.split('/')) {
    if (
      seg.length === 0 ||
      seg === '.' ||
      seg === '..' ||
      /[. ]$/u.test(seg) ||
      WINDOWS_RESERVED_SEGMENT_PATTERN.test(seg)
    ) {
      return false;
    }
  }
  return true;
}

function ancestorDirsLower(relPath: string): string[] {
  const lower = relPath.toLowerCase();
  const dirs: string[] = [];
  let slash = lower.indexOf('/');
  while (slash !== -1) {
    dirs.push(lower.slice(0, slash));
    slash = lower.indexOf('/', slash + 1);
  }
  return dirs;
}

function hasPathCollision(
  relPath: string,
  usedLowerPaths: ReadonlySet<string>,
  usedLowerDirs: ReadonlySet<string>
): boolean {
  const lower = relPath.toLowerCase();
  if (usedLowerPaths.has(lower) || usedLowerDirs.has(lower)) {
    return true;
  }
  for (const dir of ancestorDirsLower(relPath)) {
    if (usedLowerPaths.has(dir)) {
      return true;
    }
  }
  return false;
}

function markPathUsed(
  relPath: string,
  usedLowerPaths: Set<string>,
  usedLowerDirs: Set<string>
): void {
  usedLowerPaths.add(relPath.toLowerCase());
  for (const dir of ancestorDirsLower(relPath)) {
    usedLowerDirs.add(dir);
  }
}

function basenameOf(relativePath: string): string {
  const slash = relativePath.lastIndexOf('/');
  return slash >= 0 ? relativePath.slice(slash + 1) : relativePath;
}

function candidateRankTuple(
  val: ValTownParsedVal,
  originalIndex: number
): readonly [number, number, number, number] {
  return [
    val.hasExplicitFileHttpType ? 0 : 1,
    val.usesDirectServe || val.hasHttpHandlerSignature ? 0 : 1,
    PREFERRED_ENTRY_BASENAME_PATTERN.test(basenameOf(val.relativePath)) ? 0 : 1,
    originalIndex,
  ];
}

function compareTuples(
  a: readonly [number, number, number, number],
  b: readonly [number, number, number, number]
): number {
  for (let i = 0; i < 4; i += 1) {
    if (a[i]! !== b[i]!) return a[i]! - b[i]!;
  }
  return 0;
}

/**
 * Extracts the first call argument slice starting right after `(` while
 * respecting nested brackets and quoted strings on comment-stripped source.
 */
function extractFirstCallArgument(source: string, openParenIndex: number): string | null {
  let depth = 0;
  let inQuote: string | null = null;
  let i = openParenIndex + 1;

  while (i < source.length) {
    const ch = source[i]!;
    if (inQuote) {
      if (ch === '\\') {
        i += 2;
        continue;
      }
      if (ch === inQuote) {
        inQuote = null;
      }
      i += 1;
      continue;
    }

    if (ch === "'" || ch === '"' || ch === '`') {
      inQuote = ch;
      i += 1;
      continue;
    }
    if (ch === '(' || ch === '{' || ch === '[') {
      depth += 1;
      i += 1;
      continue;
    }
    if (ch === ')' || ch === '}' || ch === ']') {
      if (depth === 0) {
        return ch === ')' ? source.slice(openParenIndex + 1, i) : null;
      }
      depth -= 1;
      i += 1;
      continue;
    }
    if (ch === ',' && depth === 0) {
      return source.slice(openParenIndex + 1, i);
    }
    i += 1;
  }

  return null;
}

/**
 * True only when every direct `Deno.serve` / `Deno.listen` / `Deno.listenTls`
 * call passes an options object with `hostname: '127.0.0.1'`.
 */
function hasExplicitLoopbackHostname(rawCode: string): boolean {
  const { withoutComments, withoutCommentsOrStrings } = stripValTownJsCommentsAndStrings(rawCode);
  DIRECT_SERVE_CALL_PATTERN.lastIndex = 0;
  let match: RegExpExecArray | null;
  let callCount = 0;

  while ((match = DIRECT_SERVE_CALL_PATTERN.exec(withoutCommentsOrStrings)) !== null) {
    callCount += 1;
    const openParen = match.index + match[0].length - 1;
    const firstArg = extractFirstCallArgument(withoutComments, openParen);
    if (!firstArg) return false;
    const trimmed = firstArg.trim();
    if (!trimmed.startsWith('{') || !trimmed.endsWith('}')) return false;
    if (!LOOPBACK_HOSTNAME_OPTION_PATTERN.test(trimmed)) return false;
  }

  return callCount > 0;
}

function allocateWrapperRelPath(
  language: 'typescript' | 'javascript',
  usedLowerPaths: ReadonlySet<string>,
  usedLowerDirs: ReadonlySet<string>
): string {
  const ext = language === 'javascript' ? '.js' : '.ts';
  const primary = `src/main${ext}`;
  if (!hasPathCollision(primary, usedLowerPaths, usedLowerDirs)) {
    return primary;
  }
  const fallback = `src/lingua-main${ext}`;
  if (!hasPathCollision(fallback, usedLowerPaths, usedLowerDirs)) {
    return fallback;
  }
  let suffix = 2;
  while (hasPathCollision(`src/lingua-main-${suffix}${ext}`, usedLowerPaths, usedLowerDirs)) {
    suffix += 1;
  }
  return `src/lingua-main-${suffix}${ext}`;
}

function buildWrapperSource(
  entryRelativePath: string,
  language: 'typescript' | 'javascript'
): string {
  const specifier = `./${entryRelativePath}`;
  if (language === 'javascript') {
    return `// SPDX-License-Identifier: MIT
import valModule from ${JSON.stringify(specifier)};

function resolveHandler(mod) {
  if (typeof mod === 'function') {
    return mod;
  }
  if (typeof mod === 'object' && mod !== null && typeof mod.fetch === 'function') {
    return (req) => mod.fetch(req);
  }
  throw new TypeError(
    'Imported Val Town module must default-export a Request handler or { fetch } object.'
  );
}

function resolvePort(raw) {
  const parsed = Number(raw);
  return Number.isInteger(parsed) && parsed >= 1 && parsed <= 65535 ? parsed : 8000;
}

if (import.meta.main) {
  const handler = resolveHandler(valModule);
  const port = resolvePort(Deno.env.get('PORT'));
  Deno.serve({ hostname: '127.0.0.1', port }, handler);
}
`;
  }

  return `// SPDX-License-Identifier: MIT
import valModule from ${JSON.stringify(specifier)};

type FetchHandler = (req: Request) => Response | Promise<Response>;

function resolveHandler(mod: unknown): FetchHandler {
  if (typeof mod === 'function') {
    return mod as FetchHandler;
  }
  if (
    typeof mod === 'object' &&
    mod !== null &&
    'fetch' in mod &&
    typeof (mod as { fetch?: unknown }).fetch === 'function'
  ) {
    const target = mod as { fetch: FetchHandler };
    return (req: Request) => target.fetch(req);
  }
  throw new TypeError(
    'Imported Val Town module must default-export a Request handler or { fetch } object.'
  );
}

function resolvePort(raw: string | undefined): number {
  const parsed = Number(raw);
  return Number.isInteger(parsed) && parsed >= 1 && parsed <= 65535 ? parsed : 8000;
}

if (import.meta.main) {
  const handler = resolveHandler(valModule);
  const port = resolvePort(Deno.env.get('PORT'));
  Deno.serve({ hostname: '127.0.0.1', port }, handler);
}
`;
}

function buildDenoJsonc(allowEnvKeys: ReadonlyArray<string>, entryFile: string): string {
  const envFlag = `--allow-env=${allowEnvKeys.join(',')}`;
  const startCommand = `deno run --allow-net=127.0.0.1 ${envFlag} ${entryFile}`;
  return `// SPDX-License-Identifier: MIT
{
  "tasks": {
    "start": ${JSON.stringify(startCommand)}
  }
}
`;
}

function buildReadme(options: {
  entryFile: string;
  recordEnvKeys: ReadonlyArray<string>;
  needsLoopbackHostEdit: boolean;
  needsOutboundNetNote: boolean;
  esmTownImports: ReadonlyArray<string>;
  omittedFiles: ReadonlyArray<string>;
  skippedHttpValCount: number;
}): string {
  const lines: string[] = [
    '<!-- SPDX-License-Identifier: MIT -->',
    '# Deno HTTP val',
    '',
    'Local HTTP val project scaffolded by Lingua from a Val Town export.',
    '',
    '## Run',
    '',
    '```sh',
    'deno task start',
    '```',
    '',
    `Entry point: \`${options.entryFile}\` (bound to \`127.0.0.1\`, \`PORT\` defaults to \`8000\`).`,
  ];

  if (options.needsLoopbackHostEdit) {
    lines.push(
      '',
      '## Loopback bind required before starting',
      '',
      "Your imported val calls `Deno.serve` / `Deno.listen` without explicitly binding `127.0.0.1`. Update the call to pass `{ hostname: '127.0.0.1' }` (for example `Deno.serve({ hostname: '127.0.0.1', port: Number(Deno.env.get('PORT') ?? '8000') }, handler)`) so it matches `--allow-net=127.0.0.1` in `deno.jsonc`."
    );
  }

  if (options.recordEnvKeys.length > 0) {
    lines.push(
      '',
      '## Environment variables',
      '',
      `Live secret values were not imported. \`deno.jsonc\` grants explicit \`--allow-env\` access for: ${options.recordEnvKeys.map((k) => `\`${k}\``).join(', ')}.`,
      'Pass them in your shell or a local `.env` file (already git-ignored) before running `deno task start`.'
    );
  }

  if (options.needsOutboundNetNote) {
    lines.push(
      '',
      '## Outbound network hosts',
      '',
      'This val makes outbound network calls (`fetch`, `WebSocket`, or `Deno.connect`). Add only the hosts it needs to `deno.jsonc`, for example `--allow-net=127.0.0.1,api.example.com`.'
    );
  }

  if (options.esmTownImports.length > 0) {
    lines.push(
      '',
      '## `esm.town` imports',
      '',
      'Deno denies imports from `esm.town` today without `--allow-import`, and `esm.town` is expected to stop resolving when Val Town shuts down. Migrate these imports to `npm:` or `jsr:` packages:',
      '',
      ...options.esmTownImports.map((specifier) => `- \`${specifier}\``),
      '',
      'If you temporarily test with `--allow-import=esm.town,...`, remember that `--allow-import` overrides Deno’s default import host allowlist, so list any default hosts you also use (such as `jsr.io` or `deno.land`).'
    );
  }

  if (options.skippedHttpValCount > 0) {
    lines.push(
      '',
      '## Additional HTTP vals not wired',
      '',
      `This project is scoped to the primary HTTP val record. ${options.skippedHttpValCount} additional HTTP candidate(s) in the export were not wired into \`deno.jsonc\`.`
    );
  }

  if (options.omittedFiles.length > 0) {
    lines.push(
      '',
      '## Omitted files',
      '',
      'The following non-code, truncated, or conflicting files from this val record were not included in the scaffold:',
      '',
      ...options.omittedFiles.map((filePath) => `- \`${filePath}\``)
    );
  }

  lines.push('');
  return lines.join('\n');
}

export function buildValTownHttpProjectPlan(
  preview: ValTownImporterPreview
): ValTownHttpProjectPlan | null {
  const candidates: Array<{ val: ValTownParsedVal; index: number }> = [];
  for (let i = 0; i < preview.vals.length; i += 1) {
    const val = preview.vals[i]!;
    if (val.usesDirectServe || (val.kind === 'http' && val.hasDefaultExport)) {
      candidates.push({ val, index: i });
    }
  }
  if (candidates.length === 0) return null;

  candidates.sort((a, b) =>
    compareTuples(candidateRankTuple(a.val, a.index), candidateRankTuple(b.val, b.index))
  );

  const selected = candidates[0]!.val;
  const skippedHttpValCount = candidates.length - 1;
  const recordVals = preview.vals.filter(
    (val) => val.sourceRecordIndex === selected.sourceRecordIndex
  );
  const omittedFileSet = new Set<string>(
    preview.omittedFilesByRecord[selected.sourceRecordIndex] ?? []
  );

  const files: Array<{ relPath: string; content: string }> = [];
  const usedLowerPaths = new Set<string>(['deno.jsonc', '.gitignore', 'readme.md']);
  const usedLowerDirs = new Set<string>();
  const includedVals: ValTownParsedVal[] = [];

  // Reserve the chosen entry file first so colliding secondary paths cannot displace it.
  const selectedRelPath = `src/${selected.relativePath}`;
  if (
    !hasSafeWindowsSegments(selectedRelPath) ||
    hasPathCollision(selectedRelPath, usedLowerPaths, usedLowerDirs)
  ) {
    return null;
  }
  markPathUsed(selectedRelPath, usedLowerPaths, usedLowerDirs);

  for (const val of recordVals) {
    if (val === selected) {
      files.push({ relPath: selectedRelPath, content: val.rawCode });
      includedVals.push(val);
      continue;
    }
    const relPath = `src/${val.relativePath}`;
    if (
      !hasSafeWindowsSegments(relPath) ||
      hasPathCollision(relPath, usedLowerPaths, usedLowerDirs)
    ) {
      omittedFileSet.add(val.relativePath);
      continue;
    }
    markPathUsed(relPath, usedLowerPaths, usedLowerDirs);
    files.push({ relPath, content: val.rawCode });
    includedVals.push(val);
  }

  const recordEnvSet = new Set<string>();
  const recordEsmImportSet = new Set<string>();
  let recordNeedsOutboundNet = false;
  for (const val of includedVals) {
    if (val.usesOutboundNet) {
      recordNeedsOutboundNet = true;
    }
    for (const spec of val.esmTownImports) {
      recordEsmImportSet.add(spec);
    }
    for (const key of val.envPlaceholders) {
      if (key !== 'PORT' && VALID_VAL_TOWN_ENV_KEY_PATTERN.test(key)) {
        recordEnvSet.add(key);
      }
    }
  }
  const recordEnvKeys = [...recordEnvSet].sort();
  const recordEsmImports = [...recordEsmImportSet].sort();
  const allowEnvKeys = ['PORT', ...recordEnvKeys];
  const omittedFiles = [...omittedFileSet].sort();

  let entryFile: string;
  let needsLoopbackHostEdit = false;

  if (selected.usesDirectServe) {
    entryFile = selectedRelPath;
    needsLoopbackHostEdit = !hasExplicitLoopbackHostname(selected.rawCode);
  } else {
    entryFile = allocateWrapperRelPath(selected.language, usedLowerPaths, usedLowerDirs);
    markPathUsed(entryFile, usedLowerPaths, usedLowerDirs);
    files.unshift({
      relPath: entryFile,
      content: buildWrapperSource(selected.relativePath, selected.language),
    });
  }

  files.push(
    {
      relPath: 'deno.jsonc',
      content: buildDenoJsonc(allowEnvKeys, entryFile),
    },
    {
      relPath: '.gitignore',
      content: DENO_HTTP_VAL_GITIGNORE,
    },
    {
      relPath: 'README.md',
      content: buildReadme({
        entryFile,
        recordEnvKeys,
        needsLoopbackHostEdit,
        needsOutboundNetNote: recordNeedsOutboundNet,
        esmTownImports: recordEsmImports,
        omittedFiles,
        skippedHttpValCount,
      }),
    }
  );

  const parsed = parseProjectTemplate({
    schemaVersion: 1,
    id: DENO_HTTP_VAL_TEMPLATE_ID,
    labelKey: DENO_HTTP_VAL_LABEL_KEY,
    descriptionKey: DENO_HTTP_VAL_DESCRIPTION_KEY,
    language: selected.language,
    entryFile,
    files,
    runCommand: DENO_HTTP_VAL_RUN_COMMAND,
    license: DENO_HTTP_VAL_LICENSE,
  });

  if (!parsed.ok) return null;

  return {
    template: parsed.template,
    needsLoopbackHostEdit,
    skippedHttpValCount,
    omittedFileCount: omittedFiles.length,
  };
}
