#!/usr/bin/env node
// Agentic benchmark: run headless coding agents on seeded-bug cases with and
// without the Lingua CLI + skill, and record success, tool calls, tokens and time.
//
//   node scripts/bench-agentic.mjs check                 # each case fails unfixed, passes fixed
//   node scripts/bench-agentic.mjs run --reps 1 --dry-run
//   node scripts/bench-agentic.mjs run --agent claude --suite debug --reps 3
//   node scripts/bench-agentic.mjs report output/bench/<run>.jsonl
//
// See bench/agentic/README.md for the conditions and what each metric means.

import { spawn, spawnSync } from 'node:child_process';
import { appendFileSync, chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

import { stripArgSeparator } from './lib/cli-args.mjs';
import {
  AGENTS,
  AGY_BENCH_PLUGIN,
  BENCH_ISOLATION_VERSION,
  BENCH_MCP_SERVER,
  CONDITIONS,
  DEFAULT_AGENTS,
  DEFAULT_CONDITIONS,
  FORCED_HINT,
  agentCommand,
  agyMetrics,
  buildMatrix,
  claudeMetrics,
  codexMetrics,
  detectContamination,
  evaluateQualification,
  freeLoopbackPort,
  injectBenchPort,
  loadCases,
  openAiCompatMetrics,
  prepareAgyHome,
  prepareCodexEnv,
  stagedFolders,
  summarize,
  validateCodexSetup,
  verifyCodexAuthLink,
  withLingua,
} from './lib/benchAgentic.mjs';
import { disposeBenchMcpBundle, startBenchMcpFixture } from './lib/benchMcpFixture.mjs';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const casesDir = path.join(repoRoot, 'bench/agentic/cases');
const skillsDir = path.join(repoRoot, 'skills');
const cliBundle = path.join(repoRoot, 'dist/cli/lingua.cjs');
const openAiAgentScript = path.join(repoRoot, 'scripts/lib/benchOpenAiAgent.mjs');
const VERIFY_TIMEOUT_MS = 120_000;

const OUTPUT_EXCERPT_BYTES = 2_000;

function fail(message) {
  console.error(`bench-agentic: ${message}`);
  process.exit(1);
}

function list(value, allowed, label) {
  if (value === undefined) return allowed;
  const items = value.split(',').map(item => item.trim()).filter(Boolean);
  const unknown = items.filter(item => !allowed.includes(item));
  if (unknown.length > 0) fail(`unknown ${label}: ${unknown.join(', ')} (allowed: ${allowed.join(', ')})`);
  return items;
}

function onPath(command) {
  return spawnSync(process.platform === 'win32' ? 'where' : 'which', [command], { stdio: 'ignore' }).status === 0;
}

function excerpt(text) {
  return text.length > OUTPUT_EXCERPT_BYTES ? `${text.slice(0, OUTPUT_EXCERPT_BYTES)}…` : text;
}

/** Copy one or more folders into a fresh directory, later folders overwriting earlier files. */
function stage(target, folders, item) {
  mkdirSync(target, { recursive: true });
  for (const folder of folders) cpSync(folder, target, { recursive: true });
  if (item.ephemeralPort === true) injectBenchPort(target, freeLoopbackPort());
  return target;
}

function verify(item, workDir, goCache) {
  cpSync(path.join(item.dir, 'verify'), workDir, { recursive: true });
  const [command, ...args] = item.verify;
  const result = spawnSync(command, args, {
    cwd: workDir,
    encoding: 'utf8',
    timeout: VERIFY_TIMEOUT_MS,
    env: { ...process.env, ...(goCache ? { GOCACHE: goCache } : {}), GOFLAGS: '-mod=mod' },
  });
  const errorLine = result.error ? `${result.error.message}\n` : '';
  return { exitCode: result.status ?? -1, output: excerpt(`${errorLine}${result.stdout ?? ''}${result.stderr ?? ''}`) };
}

function runCheck(cases) {
  const root = mkdtempSync(path.join(os.tmpdir(), 'lingua-bench-check-'));
  let checked = 0;
  let failed = 0;
  try {
    for (const item of cases) {
      if (!onPath(item.verify[0])) {
        console.log(`skip  ${item.id} (${item.verify[0]} not on PATH)`);
        continue;
      }
      // The shell work tree is the superset: project plus any evidence files.
      const shellFolders = stagedFolders(item, 'shell');
      const buggy = verify(item, stage(path.join(root, item.id, 'buggy'), shellFolders, item));
      const fixed = verify(
        item,
        stage(path.join(root, item.id, 'fixed'), [...shellFolders, path.join(item.dir, 'solution')], item)
      );
      checked += 1;
      const ok = buggy.exitCode !== 0 && fixed.exitCode === 0;
      if (!ok) failed += 1;
      console.log(
        `${ok ? 'ok   ' : 'FAIL '} ${item.id} (unfixed exit ${buggy.exitCode}, fixed exit ${fixed.exitCode})`
      );
      if (!ok) console.log(fixed.exitCode === 0 ? buggy.output : fixed.output);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
  if (checked === 0) fail('no case could be checked');
  if (failed > 0) fail(`${failed} case(s) failed the check`);
}

function git(workDir, args) {
  return spawnSync('git', ['-c', 'user.name=bench', '-c', 'user.email=bench@localhost', ...args], {
    cwd: workDir,
    encoding: 'utf8',
  });
}

function shellSingleQuote(value) {
  return `'${value.replace(/'/gu, `'\\''`)}'`;
}

/** PATH entry with the repo's CLI as `lingua`, or a stub so a Homebrew install stays out of the shell condition. */
function writeLinguaShim(binDir, condition) {
  mkdirSync(binDir, { recursive: true });
  const shim = path.join(binDir, 'lingua');
  writeFileSync(
    shim,
    withLingua(condition)
      ? `#!/bin/sh\nexec ${shellSingleQuote(process.execPath)} ${shellSingleQuote(cliBundle)} "$@"\n`
      : '#!/bin/sh\necho "lingua: command not found" >&2\nexit 127\n'
  );
  chmodSync(shim, 0o755);
}

function runAgent({ command, args, cwd, env, timeoutMs }) {
  return new Promise(resolve => {
    const started = Date.now();
    const child = spawn(command, args, { cwd, env, stdio: ['ignore', 'pipe', 'pipe'], detached: true });
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    let killTimer = null;
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', chunk => (stdout += chunk));
    child.stderr.on('data', chunk => (stderr += chunk));
    const kill = signal => {
      if (child.pid === undefined) return;
      try {
        process.kill(-child.pid, signal);
      } catch {
        // Already gone.
      }
    };
    const cleanupTimers = () => {
      clearTimeout(timer);
      if (killTimer !== null) {
        clearTimeout(killTimer);
        killTimer = null;
      }
    };
    const timer = setTimeout(() => {
      timedOut = true;
      kill('SIGTERM');
      killTimer = setTimeout(() => kill('SIGKILL'), 5_000);
      killTimer.unref();
    }, timeoutMs);
    child.on('error', error => {
      cleanupTimers();
      resolve({ exitCode: -1, stdout, stderr: `${stderr}${error.message}`, timedOut, durationMs: Date.now() - started });
    });
    // Background children of the agent must not outlive it into verify() or the next run,
    // nor hold its pipes open.
    child.on('exit', () => kill('SIGKILL'));
    child.on('close', code => {
      cleanupTimers();
      resolve({ exitCode: code ?? -1, stdout, stderr, timedOut, durationMs: Date.now() - started });
    });
  });
}

async function runMatrix(runs, options) {
  const missingAgents = [...new Set(runs.map(run => run.agent))]
    .filter(agent => agent !== 'openai-compat')
    .filter(agent => !onPath(agent));
  if (missingAgents.length > 0) fail(`agent CLI not on PATH: ${missingAgents.join(', ')}`);
  if (runs.some(run => run.agent === 'openai-compat') && !options.model) {
    fail('--model is required when using --agent openai-compat');
  }
  if (runs.some(run => withLingua(run.condition)) && !existsSync(cliBundle)) {
    fail('dist/cli/lingua.cjs is missing; run pnpm run build:cli first');
  }
  let codexSetup = null;
  if (runs.some(run => run.agent === 'codex')) {
    try {
      codexSetup = validateCodexSetup();
    } catch (error) {
      fail(error instanceof Error ? error.message : String(error));
    }
    for (const key of codexSetup.droppedProviderKeys) {
      console.warn(
        `bench-agentic: warning: dropped model_providers.${codexSetup.provider}.${key} from the isolated Codex config; move any secret it holds to env_key or env_http_headers.`
      );
    }
    const shell = process.env.SHELL ?? '';
    if (shell && !shell.endsWith('/zsh')) {
      console.warn(
        `bench-agentic: warning: SHELL is ${shell}; ZDOTDIR only isolates zsh, so verify contamination flags on every Codex run.`
      );
    }
  }
  const runId = new Date().toISOString().replace(/[:.]/gu, '-');
  // Outside the repository, so agents do not pick up Lingua's own CLAUDE.md or AGENTS.md.
  const cacheHome = process.env.XDG_CACHE_HOME?.trim() || path.join(os.homedir(), '.cache');
  const benchCacheRoot = path.resolve(cacheHome, 'lingua-bench');
  const runRoot = path.join(benchCacheRoot, runId);
  const outFile = path.resolve(options.out ?? path.join(repoRoot, 'output/bench', `${runId}.jsonl`));
  const eventsDir = outFile.endsWith('.jsonl') ? `${outFile.slice(0, -6)}.events` : `${outFile}.events`;
  mkdirSync(path.dirname(outFile), { recursive: true });
  mkdirSync(eventsDir, { recursive: true });
  const goCache = path.join(benchCacheRoot, 'go-cache');
  const bare = Boolean(process.env.ANTHROPIC_API_KEY);
  console.log(`run ${runId}: ${runs.length} run(s) → ${path.relative(repoRoot, outFile)}`);
  const codexAuthLinks = [];

  try {
    for (const [index, run] of runs.entries()) {
      const name = `${run.case.id}-${run.agent}-${run.condition}-${run.rep}`;
      const workDir = stage(path.join(runRoot, name, 'work'), stagedFolders(run.case, run.condition), run.case);
      const binDir = path.join(runRoot, name, 'bin');
      writeLinguaShim(binDir, run.condition);
      if ((run.agent === 'codex' || run.agent === 'agy') && withLingua(run.condition)) {
        cpSync(path.join(skillsDir, 'lingua-verify'), path.join(workDir, '.agents/skills/lingua-verify'), {
          recursive: true,
        });
      }
      git(workDir, ['init', '-q']);
      appendFileSync(path.join(workDir, '.git/info/exclude'), '\n.agents/\n');
      git(workDir, ['add', '-A']);
      git(workDir, ['commit', '-q', '-m', 'case']);

      let mcpFixture = null;
      if (run.case.workbench === true && withLingua(run.condition)) {
        const sessionFile = path.join(runRoot, name, 'local-mcp-session.json');
        mcpFixture = await startBenchMcpFixture({
          caseDir: run.case.dir,
          workDir,
          sessionFile,
        });
      }
      if (run.agent === 'agy' && withLingua(run.condition) && mcpFixture) {
        const pluginDir = path.join(workDir, '.agents/plugins', AGY_BENCH_PLUGIN);
        mkdirSync(pluginDir, { recursive: true });
        writeFileSync(path.join(pluginDir, 'plugin.json'), JSON.stringify({ name: AGY_BENCH_PLUGIN }));
        writeFileSync(
          path.join(pluginDir, 'mcp_config.json'),
          JSON.stringify({
            mcpServers: {
              [BENCH_MCP_SERVER]: {
                command: process.execPath,
                args: [cliBundle, 'mcp', '--session-file', mcpFixture.sessionFile],
              },
            },
          })
        );
      }
      let result;
      let codexEnv = null;
      try {
        const mcpBridge = mcpFixture
          ? { nodePath: process.execPath, cliBundle, sessionFile: mcpFixture.sessionFile }
          : undefined;
        if (run.agent === 'codex') {
          codexEnv = prepareCodexEnv(path.join(runRoot, name), binDir);
          if (codexEnv.authSymlinkPath) codexAuthLinks.push(codexEnv);
        }

        const { command, args } = agentCommand({
          agent: run.agent,
          condition: run.condition,
          prompt: run.condition === 'lingua-forced' ? `${run.case.prompt}${FORCED_HINT}` : run.case.prompt,
          workDir,
          skillsDir,
          model: options.model,
          bare,
          mcpBridge,
          baseUrl: options.baseUrl,
          apiKeyEnv: options.apiKeyEnv,
          openAiAgentScript,
        });
        const env = {
          ...process.env,
          PATH: `${binDir}${path.delimiter}${process.env.PATH ?? ''}`,
          GOCACHE: goCache,
          GOFLAGS: '-mod=mod',
          ...(mcpFixture ? { LINGUA_LOCAL_MCP_SESSION_FILE: mcpFixture.sessionFile } : {}),
          ...(run.agent === 'agy' ? prepareAgyHome(path.join(runRoot, name)) : {}),
          ...(codexEnv ? codexEnv.env : {}),
        };
        result = await runAgent({ command, args, cwd: workDir, env, timeoutMs: options.timeoutMs });
      } finally {
        if (mcpFixture) await mcpFixture.close();
      }
      writeFileSync(path.join(eventsDir, `${name}.jsonl`), result.stdout);
      const metrics =
        run.agent === 'claude'
          ? claudeMetrics(result.stdout)
          : run.agent === 'codex'
            ? codexMetrics(result.stdout)
            : run.agent === 'agy'
              ? agyMetrics(result.stdout)
              : openAiCompatMetrics(result.stdout);
      const contamination = detectContamination({
        agent: run.agent,
        stdout: result.stdout,
        binDir,
        sourceCodexHome: codexEnv?.sourceCodexHome ?? codexSetup?.sourceCodexHome,
      });
      const changed = git(workDir, ['status', '--porcelain']).stdout.split('\n').filter(Boolean).length;
      const verdict = verify(run.case, workDir, goCache);
      const record = {
        runId,
        case: run.case.id,
        suite: run.case.suite,
        language: run.case.language,
        homeCourt: run.case.homeCourt === true,
        agent: run.agent,
        condition: run.condition,
        rep: run.rep,
        isolation: BENCH_ISOLATION_VERSION,
        success: verdict.exitCode === 0,
        verifyExitCode: verdict.exitCode,
        verifyOutput: verdict.output,
        durationMs: result.durationMs,
        timedOut: result.timedOut,
        agentExitCode: result.exitCode,
        filesChanged: changed,
        ...metrics,
        model: metrics.model ?? options.model ?? codexEnv?.model ?? null,
        reasoningEffort: codexEnv?.reasoningEffort ?? null,
        contaminated: contamination.contaminated,
        ...(contamination.reasons.length > 0 ? { contaminationReasons: contamination.reasons } : {}),
        stderr: excerpt(result.stderr),
      };
      appendFileSync(outFile, `${JSON.stringify(record)}\n`);
      console.log(
        `[${index + 1}/${runs.length}] ${name}: ${record.success ? 'pass' : 'fail'} · ${record.toolCalls} tool calls · ` +
          `${record.inputTokens}/${record.outputTokens} tokens · ${(record.durationMs / 1000).toFixed(0)} s` +
          (record.linguaCalls > 0 ? ` · lingua ×${record.linguaCalls}` : '') +
          (record.mcpCalls > 0 ? ` · mcp ×${record.mcpCalls}` : '') +
          (record.timedOut ? ' · TIMEOUT' : '') +
          (record.contaminated ? ` · CONTAMINATED (${contamination.reasons.join('; ')})` : '')
      );
      if (codexEnv) verifyCodexAuthLink(codexEnv.authSymlinkPath, codexEnv.sourceAuthPath ?? undefined);
    }
  } finally {
    disposeBenchMcpBundle();
    // A replaced auth.json may hold the only copy of a rotated token, so its run directory must survive.
    const replacedAuth = codexAuthLinks.filter(link => {
      try {
        verifyCodexAuthLink(link.authSymlinkPath, link.sourceAuthPath);
        return false;
      } catch {
        return true;
      }
    });
    for (const link of replacedAuth) {
      console.error(
        `bench-agentic: kept ${runRoot} because Codex replaced ${link.authSymlinkPath}` +
          (existsSync(link.authSymlinkPath)
            ? `; if it holds a newer token, restore it with: cp ${shellSingleQuote(link.authSymlinkPath)} ${shellSingleQuote(link.sourceAuthPath)}`
            : '')
      );
    }
    if (!options.keep && replacedAuth.length === 0) rmSync(runRoot, { recursive: true, force: true });
  }
  // After cleanup: report exits the process when every record is contaminated.
  report([outFile]);
}

function readRecords(files, label) {
  if (files.length === 0) fail(`${label} needs at least one .jsonl file`);
  const records = files.flatMap(file =>
    readFileSync(file, 'utf8')
      .split('\n')
      .filter(line => line.trim() !== '')
      .map(line => JSON.parse(line))
  );
  if (records.length === 0) fail(`no records to ${label}`);
  return records;
}

function loadHomeCourtIds() {
  try {
    return new Set(loadCases(casesDir).filter(item => item.homeCourt === true).map(item => item.id));
  } catch {
    return new Set();
  }
}

function isHomeCourtRecord(record, homeCourtIds) {
  return record.homeCourt === true || (record.homeCourt === undefined && homeCourtIds.has(record.case));
}

function warnMixedIsolation(records) {
  const isolationsByAgent = new Map();
  for (const record of records) {
    const key = record.agent;
    if (!isolationsByAgent.has(key)) isolationsByAgent.set(key, new Set());
    isolationsByAgent.get(key).add(record.isolation ?? 0);
  }
  for (const [agent, versions] of isolationsByAgent) {
    if (versions.size > 1) {
      console.warn(
        `bench-agentic: warning: mixing isolation versions (${[...versions].sort((a, b) => a - b).join(', ')}) for ${agent}; do not compare pre- and post-isolation runs.`
      );
    }
  }
}

function printSummaryTable(rows, heading) {
  const format = value => (value === null ? '—' : Number.isInteger(value) ? String(value) : value.toFixed(1));
  const formatRange = (med, min, max) => {
    if (med === null) return '—';
    const minText = format(min);
    const maxText = format(max);
    return minText === maxText ? format(med) : `${format(med)} (${minText}–${maxText})`;
  };
  if (heading) console.log(`\n${heading}`);
  console.log('\n| agent | condition | runs | success | tool calls | input tokens | output tokens | seconds | used lingua | used mcp |');
  console.log('| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |');
  for (const row of rows) {
    console.log(
      `| ${row.agent} | ${row.condition} | ${row.runs} | ${(row.successRate * 100).toFixed(0)} % | ` +
        `${format(row.medianToolCalls)} | ${formatRange(row.medianInputTokens, row.minInputTokens, row.maxInputTokens)} | ` +
        `${format(row.medianOutputTokens)} | ${formatRange(row.medianSeconds, row.minSeconds, row.maxSeconds)} | ` +
        `${row.runsUsingLingua}/${row.runs} | ${row.runsUsingMcp}/${row.runs} |`
    );
  }
}

function report(files) {
  const records = readRecords(files, 'report');
  const homeCourtIds = loadHomeCourtIds();
  const contaminatedCount = records.filter(record => record.contaminated === true).length;
  const clean = records.filter(record => record.contaminated !== true);
  if (clean.length === 0) fail(`all ${records.length} record(s) were excluded as contaminated`);
  warnMixedIsolation(clean);
  if (contaminatedCount > 0) {
    console.warn(`bench-agentic: excluded ${contaminatedCount} contaminated run(s) from summary.`);
  }
  const general = clean.filter(record => !isHomeCourtRecord(record, homeCourtIds));
  const homeCourt = clean.filter(record => isHomeCourtRecord(record, homeCourtIds));
  if (general.length > 0) printSummaryTable(summarize(general), homeCourt.length > 0 ? '### General cases' : undefined);
  if (homeCourt.length > 0) printSummaryTable(summarize(homeCourt), '### Home-court cases (contract regressions)');
}

function qualify(files) {
  const records = readRecords(files, 'qualify');
  const homeCourtIds = loadHomeCourtIds();
  const shellRecords = records.filter(record => record.condition === 'shell' && !isHomeCourtRecord(record, homeCourtIds));
  const contaminatedCount = shellRecords.filter(record => record.contaminated === true).length;
  if (contaminatedCount > 0) {
    console.warn(`bench-agentic: excluded ${contaminatedCount} contaminated shell run(s) from qualification.`);
  }
  warnMixedIsolation(shellRecords.filter(record => record.contaminated !== true));
  const results = evaluateQualification(records, { homeCourtIds });
  if (results.length === 0) fail('no clean non-homeCourt shell records to qualify');
  const fmt = value => (value === null ? '—' : Number.isInteger(value) ? String(value) : value.toFixed(1));
  const fmtCalls = (med, min, max) => {
    const minText = fmt(min);
    const maxText = fmt(max);
    return minText === maxText ? fmt(med) : `${fmt(med)} (${minText}–${maxText})`;
  };
  console.log('\n| case | agents | hard | status |');
  console.log('| --- | --- | --- | --- |');
  for (const entry of results) {
    const summary =
      entry.agents.length === 0
        ? '—'
        : entry.agents
            .map(a => `${a.agent}: ${a.passed}/${a.runs} calls ${fmtCalls(a.medianToolCalls, a.minToolCalls, a.maxToolCalls)}${a.hard ? '*' : ''}`)
            .join('; ');
    console.log(`| ${entry.caseId} | ${summary} | ${entry.hardAgents}/${entry.agents.length} | ${entry.status} |`);
  }
  if (results.some(entry => !entry.qualified)) process.exitCode = 1;
}

const { values, positionals } = parseArgs({
  args: stripArgSeparator(process.argv.slice(2)),
  allowPositionals: true,
  options: {
    agent: { type: 'string' },
    condition: { type: 'string' },
    suite: { type: 'string' },
    case: { type: 'string' },
    reps: { type: 'string', default: '1' },
    model: { type: 'string' },
    'base-url': { type: 'string' },
    'api-key-env': { type: 'string', default: 'OPENAI_API_KEY' },
    'timeout-min': { type: 'string', default: '15' },
    out: { type: 'string' },
    keep: { type: 'boolean', default: false },
    'dry-run': { type: 'boolean', default: false },
  },
});

const [subcommand, ...rest] = positionals;
if (subcommand === 'report') {
  report(rest);
} else if (subcommand === 'qualify') {
  qualify(rest);
} else if (subcommand === 'check' || subcommand === 'run') {
  const caseIds = values.case?.split(',').map(item => item.trim()).filter(Boolean);
  const reps = Number(values.reps);
  const timeoutMinutes = Number(values['timeout-min']);
  if (!Number.isInteger(reps) || reps < 1) fail('--reps must be a positive integer');
  if (!Number.isFinite(timeoutMinutes) || timeoutMinutes <= 0 || timeoutMinutes * 60_000 > 2_147_483_647) {
    fail('--timeout-min must be a positive finite number within timer limits');
  }
  const agents = values.agent === undefined ? DEFAULT_AGENTS : list(values.agent, AGENTS, 'agent');
  // --model goes to every agent, and an openai-compat model id means nothing to the others.
  if (agents.includes('openai-compat') && agents.length > 1) fail('--model is shared by every agent; run openai-compat on its own');
  const conditions = values.condition === undefined ? DEFAULT_CONDITIONS : list(values.condition, CONDITIONS, 'condition');
  const matrix = buildMatrix(loadCases(casesDir), {
    agents,
    conditions,
    reps: subcommand === 'check' ? 1 : reps,
    suite: values.suite,
    caseIds,
  });
  if (matrix.length === 0) fail('no case matches the filters');
  if (subcommand === 'check') {
    runCheck([...new Map(matrix.map(run => [run.case.id, run.case])).values()]);
  } else if (values['dry-run']) {
    for (const run of matrix) console.log(`${run.case.id}\t${run.agent}\t${run.condition}\t${run.rep}`);
    console.log(`${matrix.length} run(s)`);
  } else {
    await runMatrix(matrix, {
      model: values.model,
      baseUrl: values['base-url'] ?? 'http://127.0.0.1:11434/v1',
      apiKeyEnv: values['api-key-env'],
      timeoutMs: timeoutMinutes * 60_000,
      out: values.out,
      keep: values.keep,
    });
  }
} else {
  fail('usage: bench-agentic.mjs <check|run|report|qualify> [options]; see bench/agentic/README.md');
}
