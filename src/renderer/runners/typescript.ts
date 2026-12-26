import { createSourcePositionMapper } from '../../shared/sourcePosition';
import i18next from 'i18next';
import type {
  LanguageRunner,
  ExecutionContext,
  ExecutionResult,
  ExecutionError,
} from '../types/execution';
import {
  transformJSMagicComments,
  detectJSMagicComments,
  applyJSAutoLog,
  detectJSStatementStartLines,
  lineTimingRequestedByMagicComment,
  transformJSLineTiming,
} from '../utils/magicComments';
import { buildMagicLineMaps, markAutoLogLines } from './magicLineMap';
import { WorkerRunnerShell } from './workerRunnerShell';
import { injectJSLoopProtection } from '../utils/loopProtection';
import { useSettingsStore } from '../stores/settingsStore';
import { useDebuggerStore } from '../stores/debuggerStore';
import { instrumentForDebugger } from '../runtime/debuggerInstrument';
import { instrumentForTimeline } from '../runtime/timelineInstrument';
import type { LiveLoopSpan } from '../../shared/liveRun';
import { tryInstrumentForLive } from '../runtime/liveInstrument';
import {
  appendScopeCapture,
  collectTopLevelScopeNames,
} from '../utils/scopeCapture';
import { resolveRunnerTimeout, runnerStoppedResult, type TranslateFn } from './limits';
import { esbuildErrorLocation, loadEsbuild } from './esbuildLoader';

// The literal DEFAULT_TIMEOUT is gone; the runner
// resolves the deadline from the per-language Settings preset on
// every call to `execute()`.

const t: TranslateFn = (key, options) =>
  i18next.t(key, options ?? {}) as string;

type StripInMain = (code: string) => Promise<string | null>;

/** Desktop's type stripper in main; the web build has none. */
function stripBridge(): StripInMain | undefined {
  return typeof window === 'undefined' ? undefined : window.lingua?.typescript?.strip;
}

/** Null when the code needs esbuild's transform. */
async function stripInMain(strip: StripInMain, code: string): Promise<string | null> {
  try {
    return await strip(code);
  } catch {
    return null;
  }
}

export class TypeScriptRunner implements LanguageRunner {
  id = 'typescript';
  name = 'TypeScript';
  language = 'typescript' as const;
  extensions = ['.ts', '.tsx'];

  private ready = false;
  /**
   * TypeScript has an async transpile phase before the worker starts. This
   * token invalidates stale transpiles when Run/Stop is pressed while esbuild
   * is still resolving — the one piece of worker lifecycle the shell cannot
   * own, because the shell has no async step of its own.
   */
  private executionGeneration = 0;

  /** Worker boot, message pump and result assembly, shared with the JS runner. */
  private readonly shell = new WorkerRunnerShell();

  async init(): Promise<void> {
    // Desktop warms Node's stripper in main; esbuild-wasm then loads only
    // for code that needs a transform. Elsewhere it lazy-loads once across
    // all runners (see esbuildLoader.ts), off the boot path.
    const strip = stripBridge();
    if (!strip || (await stripInMain(strip, '')) === null) await loadEsbuild();
    this.ready = true;
  }

  isReady(): boolean {
    return this.ready;
  }

  /**
   * Transpile TypeScript to JavaScript: Node's type stripping on desktop,
   * which keeps every position and so needs no map, else esbuild-wasm.
   *
   * When `withMap` is true we ask esbuild for an
   * external source map. Debug runs compose it with the debugger
   * instrumenter map; normal worker runs compose it with all preceding source transforms
   * for original line and column coordinates.
   */
  private async transpile(
    code: string,
    withMap = false,
    isCurrent: () => boolean = () => true
  ): Promise<{ js: string; map?: string; error?: ExecutionError }> {
    const strip = stripBridge();
    const stripped = strip ? await stripInMain(strip, code) : null;
    if (stripped !== null) return { js: stripped };
    // Main drops a superseded request; a stopped run must not load esbuild for it.
    if (!isCurrent()) return { js: '' };
    try {
      const esbuild = await loadEsbuild();
      const result = await esbuild.transform(code, {
        loader: 'tsx',
        target: 'es2022',
        format: 'esm',
        sourcemap: withMap ? 'external' : false,
      });

      if (result.warnings.length > 0) {
        // Warnings are not fatal; just log them
        for (const w of result.warnings) {
          console.warn(`[esbuild] ${w.text}`);
        }
      }

      return { js: result.code, map: withMap ? result.map : undefined };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);

      const { line, column } = esbuildErrorLocation(err);
      return {
        js: '',
        error: {
          message: `TypeScript transpilation error: ${message}`,
          line,
          column,
        },
      };
    }
  }

  async execute(code: string, context?: ExecutionContext): Promise<ExecutionResult> {
    // Debug mode resolution mirrors the JS
    // runner: only an explicit Debug action attaches the pause protocol.
    const sourceMappingEnabled = true;
    const sourceMaps: string[] = [];
    const recordMap = (map: string) => sourceMaps.unshift(map);
    const settings = useSettingsStore.getState();
    // Resolve timeout from the per-language preset
    // unless the caller passed an explicit override.
    const { timeoutMs: timeout, timeoutPreset } = resolveRunnerTimeout(
      'typescript',
      context?.timeout,
      settings.runtimeTimeoutPresetByLanguage
    );
    const debugStore = useDebuggerStore.getState();
    const tabBreakpoints = context?.tabId
      ? debugStore.breakpointsForTab(context.tabId).filter((bp) => bp.enabled)
      : [];
    const debug = context?.debug === true;
    const record = context?.record === true && !debug;
    if (debug && context?.tabId) {
      debugStore.setSkippedSyncBreakpoints(context.tabId, []);
    }

    const sourceLineCount = code.split('\n').length;
    const { maxLoopIterations } = settings;

    // Step 1b: Transform magic comments before transpilation
    // (esbuild would strip the //=> comments during transpilation)
    const magicEntries = detectJSMagicComments(code);
    const hasMagic = magicEntries.length > 0;
    const magicTransformed = hasMagic
      ? transformJSMagicComments(code, recordMap)
      : code;
    // per-line kind side-table keyed by the
    // PRE-transpile line number (which is what `__mc` carries into
    // the worker; the transpile pass preserves that argument as-is).
    const { kindByLine: magicKindByLine, directiveByLine: magicDirectiveByLine } =
      buildMagicLineMaps(magicEntries);
    // opt-in auto-log pass before transpile. The
    // detector reads the PRE-transpile source (TypeScript syntax) so
    // a TypeScript-only construct like a type-only `as` cast does
    // not throw the bracket scanner off; esbuild strips the type
    // annotations downstream while preserving `__mc(line, …)` calls
    // verbatim, which carry the original line number.
    let codeForTranspile = magicTransformed;
    if (context?.autoLog && !debug) {
      const magicLines = new Set<number>(magicEntries.map((entry) => entry.line));
      const autoLog = applyJSAutoLog(code, magicTransformed, magicLines, context.autoLog, recordMap);
      codeForTranspile = autoLog.code;
      markAutoLogLines(magicKindByLine, autoLog.lines);
    }

    // Timing markers BEFORE transpile, mirroring the
    // auto-log strategy: the line number is baked into the call
    // argument, so esbuild's line shifts downstream cannot corrupt the
    // attribution. Debug and record runs never instrument.
    let codeWithTiming = codeForTranspile;
    if (
      !debug &&
      !record &&
      (context?.lineTiming === true ||
        lineTimingRequestedByMagicComment(this.language, code))
    ) {
      const statementLines = detectJSStatementStartLines(codeForTranspile);
      if (statementLines.length > 0) {
        codeWithTiming = transformJSLineTiming(codeForTranspile, statementLines, recordMap);
      }
    }

    this.stop();
    const executionGeneration = ++this.executionGeneration;

    // Step 2: Transpile TS -> JS. Transpile happens BEFORE the parent
    // kill timer arms; an esbuild parse error reports immediately and
    // never spawns a worker. Request a source map for TS coordinate
    // repair: debug composes it with the instrumenter map, while normal
    // runs pass the complete map chain into the worker for output and errors.
    const { js, map: tsMap, error: transpileError } =
      await this.transpile(codeWithTiming, true, () => executionGeneration === this.executionGeneration);

    if (executionGeneration !== this.executionGeneration) {
      return runnerStoppedResult(t, { stdout: [], stderr: [] });
    }

    if (transpileError) {
      const position = transpileError.line && transpileError.column
        ? createSourcePositionMapper(sourceMaps, sourceLineCount)({
            line: transpileError.line, column: transpileError.column,
          }) : null;
      return {
        stdout: [],
        stderr: [],
        result: undefined,
        executionTime: 0,
        error: { ...transpileError, line: undefined, column: undefined, ...position },
        // Transpile failures count as `'error'` so
        // the result-panel pill surfaces a clear failure variant.
        kind: 'error',
      };
    }

    if (tsMap) recordMap(tsMap);

    // Apply AST loop protection on transpiled JS so TS type annotations never trip the JS parser.
    // For record runs, instrument timeline first against the exact tsMap before adding loop guards.
    const jsProtected = !debug && !record ? injectJSLoopProtection(js, maxLoopIterations, recordMap) : js;

    // Instrument the transpiled JS when debug is on.
    // Pass the esbuild TS→JS map so the instrumenter
    // can compose it with its own JS→JS map and emit yields that fire
    // on the user's TS line numbers (which is what the breakpoint store
    // already keeps).
    const jsWithScopeCapture =
      context?.captureScope === true && !debug && !record
        ? appendScopeCapture(jsProtected, collectTopLevelScopeNames(jsProtected))
        : jsProtected;

    let instrumented = jsWithScopeCapture;
    let liveLoops: LiveLoopSpan[] | undefined;
    let nonPromotedLines: number[] | undefined;
    if (debug) {
      try {
        const result = instrumentForDebugger(js, {
          filename: context?.tabId ?? 'user-code.js',
          inputMap: tsMap,
        });
        instrumented = result.code;
        nonPromotedLines = result.nonPromotedLines;
        if (context?.tabId) {
          const nonPromotedSet = new Set(nonPromotedLines);
          const skipped = tabBreakpoints
            .filter((bp) => nonPromotedSet.has(bp.line))
            .map((bp) => bp.line);
          debugStore.setSkippedSyncBreakpoints(context.tabId, skipped);
        }
        recordMap(result.map);
      } catch {
        instrumented = js;
      }
    } else if (record) {
      try {
        const result = instrumentForTimeline(js, { filename: context?.tabId ?? 'user-code.js', inputMap: tsMap });
        recordMap(result.map);
        instrumented = injectJSLoopProtection(result.code, maxLoopIterations, recordMap);
      } catch {
        instrumented = injectJSLoopProtection(js, maxLoopIterations, recordMap);
      }
    } else if (context?.onLive) {
      const live = tryInstrumentForLive(jsWithScopeCapture, { filename: context.tabId, inputMap: tsMap, maxLine: sourceLineCount });
      if (live) {
        instrumented = live.code;
        liveLoops = live.loops;
        recordMap(live.map);
      }
    }

    // Step 3: hand the transpiled JS to the shell shared with the JavaScript
    // runner — same worker, same message pump, same result assembly.
    return this.shell.run({
      code: instrumented,
      language: 'typescript',
      timeout,
      timeoutPreset,
      debug,
      record,
      liveLoops,
      breakpoints: tabBreakpoints,
      watches: debug ? debugStore.watches.map(w => w.expression) : [],
      nonPromotedLines,
      sourceMaps,
      sourceLineCount,
      sourceMappingEnabled,
      magicKindByLine,
      magicDirectiveByLine,
      // Notebook cells transpile TypeScript themselves and run through the
      // JavaScript runner, so this path never captures a structured result.
      captureStructuredResult: false,
      context,
    });
  }

  /**
   * Bump the generation before delegating: a stop during the async transpile
   * must abort that run before it ever boots a worker. The shell has no async
   * step of its own, so the counter stays here rather than moving into it.
   */
  stop(): void {
    this.executionGeneration += 1;
    this.shell.stop();
  }
}
