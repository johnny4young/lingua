// Helpers for the agentic benchmark: case loading, run matrix, agent command
// lines, scratch homes for agy and codex, contamination detection, event-stream
// metrics and the summary table.

import { spawnSync } from 'node:child_process';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { parse as parseToml, stringify as stringifyToml } from 'smol-toml';

export const BENCH_ISOLATION_VERSION = 1;
export const DEFAULT_AGENTS = ['claude', 'codex'];
export const AGENTS = ['claude', 'codex', 'agy', 'openai-compat'];
export const DEFAULT_CONDITIONS = ['shell', 'lingua'];
export const CONDITIONS = ['shell', 'lingua', 'lingua-forced'];
export const FORCED_HINT =
  ' Before changing code, use the Lingua CLI (the lingua-verify skill; for JavaScript or TypeScript, `lingua trace <entry> --json`) to see what the program actually does.';
export const withLingua = condition => condition === 'lingua' || condition === 'lingua-forced';
const DEFAULT_AGY_MODEL = 'gemini-4-neon-medium';
// A case that starts a local server sets "ephemeralPort": true; every run's work tree then gets
// its own free port in place of this token, so a server left over from an earlier run never answers.
export const BENCH_PORT_TOKEN = '__BENCH_PORT__';
const CASE_ID = /^[a-z0-9][a-z0-9-]*$/u;
// Wrappers that still run `lingua` itself; anything else (`which`, `echo`) does not count.
const LINGUA_WRAPPER =
  String.raw`(?:!\s*|if\s+!?\s*|then\s+|time\s+|exec\s+|sudo\s+(?:-\S+\s+)*|npx\s+(?:-\S+\s+)*|env\s+(?:-\S+\s+)*|timeout\s+(?:-\S+\s+(?:\d+\s+)?)*\d+[smhd]?\s+|[A-Za-z_]\w*=(?:"[^"]*"|'[^']*'|\S*)\s+)`;
const LINGUA_COMMAND = new RegExp(
  String.raw`(?:^|[;&|\n(\x60'"])\s*${LINGUA_WRAPPER}*(?:[\w./-]*\/)?lingua(?:\s|$)`,
  'u'
);
// Only the stub's own message counts; a run whose output merely says "exit 127" is a real run.
const LINGUA_MISSING_OUTPUT = [/\blingua:\s*(?:command )?not found\b/iu, /\bcommand not found:\s*lingua\b/iu];

/** True when `command` invokes `lingua` in command position (not `which lingua` or `.lingua/`). */
export function isLinguaCommand(command) {
  return typeof command === 'string' && LINGUA_COMMAND.test(command);
}

/** True when shell output indicates the stub or missing `lingua` binary (exit 127). */
export function isLinguaMissingOutput(output) {
  return typeof output === 'string' && LINGUA_MISSING_OUTPUT.some(pattern => pattern.test(output));
}

function toolResultText(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map(part => (typeof part === 'string' ? part : typeof part?.text === 'string' ? part.text : ''))
      .join('\n');
  }
  return '';
}
// A name of its own, so a user's `lingua` entry (often url-based) never merges into the bench server.
export const BENCH_MCP_SERVER = 'lingua_bench';
// agy names a plugin's MCP server <plugin>_<server> in tool events.
export const AGY_BENCH_PLUGIN = 'lingua-bench';

function shellSingleQuote(value) {
  return `'${value.replace(/'/gu, `'\\''`)}'`;
}

function isPlainObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

// Provider keys that never hold a secret; inline credentials such as http_headers stay out of run dirs.
const CODEX_PROVIDER_KEYS = new Set([
  'name',
  'base_url',
  'env_key',
  'env_key_instructions',
  'wire_api',
  'requires_openai_auth',
  'query_params',
  'env_http_headers',
]);
const CODEX_PROVIDER_NUMERIC_KEY = /(?:retries|timeout)/u;

/** Filter a Codex config.toml to the model, effort and active provider allowlist. */
export function codexIsolatedConfig(rawToml) {
  const parsed = parseToml(rawToml);
  const out = {};
  let providerConfig = null;
  const droppedProviderKeys = [];
  if (typeof parsed.model === 'string' && parsed.model.trim() !== '') out.model = parsed.model.trim();
  if (typeof parsed.model_reasoning_effort === 'string' && parsed.model_reasoning_effort.trim() !== '') {
    out.model_reasoning_effort = parsed.model_reasoning_effort.trim();
  }
  if (typeof parsed.model_provider === 'string' && parsed.model_provider.trim() !== '') {
    const provider = parsed.model_provider.trim();
    out.model_provider = provider;
    if (
      isPlainObject(parsed.model_providers) &&
      Object.hasOwn(parsed.model_providers, provider) &&
      isPlainObject(parsed.model_providers[provider])
    ) {
      providerConfig = {};
      for (const [key, value] of Object.entries(parsed.model_providers[provider])) {
        if (CODEX_PROVIDER_KEYS.has(key) || (CODEX_PROVIDER_NUMERIC_KEY.test(key) && typeof value === 'number')) {
          providerConfig[key] = value;
        } else {
          droppedProviderKeys.push(key);
        }
      }
      out.model_providers = { [provider]: providerConfig };
    }
  }
  return {
    toml: Object.keys(out).length > 0 ? stringifyToml(out) : '',
    model: out.model ?? null,
    reasoningEffort: out.model_reasoning_effort ?? null,
    provider: out.model_provider ?? null,
    providerConfig,
    droppedProviderKeys,
  };
}

function resolveCodexPathsAndAuth(options = {}) {
  const realHome = path.resolve(options.realHome ?? os.homedir());
  const env = options.env ?? process.env;
  const sourceCodexHome = path.resolve(options.sourceCodexHome ?? (env.CODEX_HOME?.trim() || path.join(realHome, '.codex')));
  const sourceConfigPath = path.join(sourceCodexHome, 'config.toml');
  let filtered = { toml: '', model: null, reasoningEffort: null, provider: null, providerConfig: null, droppedProviderKeys: [] };
  if (existsSync(sourceConfigPath)) {
    try {
      filtered = codexIsolatedConfig(readFileSync(sourceConfigPath, 'utf8'));
    } catch (error) {
      throw new Error(
        `Invalid Codex config at ${sourceConfigPath}: ${error instanceof Error ? error.message : String(error)}`,
        { cause: error }
      );
    }
  }
  // Built-in local providers and custom tables skip the OpenAI login unless requires_openai_auth is set.
  const needsOpenAiAuth =
    filtered.provider === null || filtered.provider === 'openai' || filtered.providerConfig?.requires_openai_auth === true;
  // codex exec reads CODEX_API_KEY; it ignores OPENAI_API_KEY.
  const hasEnvAuth = !needsOpenAiAuth || Boolean(env.CODEX_API_KEY?.trim());
  const sourceAuth = path.resolve(sourceCodexHome, 'auth.json');
  const hasAuthFile = existsSync(sourceAuth);
  if (!hasEnvAuth && !hasAuthFile) {
    throw new Error(
      `Cannot authenticate isolated Codex run: CODEX_API_KEY is not set and ${sourceAuth} does not exist.`
    );
  }
  return { realHome, sourceCodexHome, sourceConfigPath, sourceAuth, hasAuthFile, filtered };
}

/** Validate Codex config and auth prerequisites before starting a benchmark matrix. */
export function validateCodexSetup(options = {}) {
  const resolved = resolveCodexPathsAndAuth(options);
  return {
    sourceCodexHome: resolved.sourceCodexHome,
    authMode: resolved.hasAuthFile ? 'symlink' : 'env',
    model: resolved.filtered.model,
    reasoningEffort: resolved.filtered.reasoningEffort,
    provider: resolved.filtered.provider,
    droppedProviderKeys: resolved.filtered.droppedProviderKeys,
  };
}

/**
 * Build an isolated CODEX_HOME and ZDOTDIR for a Codex benchmark run.
 * ZDOTDIR writes `.zshenv` and `.zprofile` so `binDir` wins even after macOS `path_helper`.
 */
export function prepareCodexEnv(runDir, binDir, options = {}) {
  const resolvedBinDir = path.resolve(binDir);
  const { sourceCodexHome, sourceAuth, hasAuthFile, filtered } = resolveCodexPathsAndAuth(options);

  const zdotdir = path.join(runDir, 'codex-zdotdir');
  mkdirSync(zdotdir, { recursive: true, mode: 0o700 });
  const pathLine = `export PATH=${shellSingleQuote(resolvedBinDir)}:"$PATH"\n`;
  writeFileSync(path.join(zdotdir, '.zshenv'), pathLine, { mode: 0o600 });
  writeFileSync(path.join(zdotdir, '.zprofile'), pathLine, { mode: 0o600 });

  const codexHome = path.join(runDir, 'codex-home');
  mkdirSync(codexHome, { recursive: true, mode: 0o700 });
  writeFileSync(path.join(codexHome, 'config.toml'), filtered.toml, { mode: 0o600 });

  // Keep the user's login whenever it exists, as an unisolated run would; env keys are only a fallback.
  let authMode = 'env';
  let authSymlinkPath = null;
  if (hasAuthFile) {
    authSymlinkPath = path.join(codexHome, 'auth.json');
    symlinkSync(sourceAuth, authSymlinkPath);
    authMode = 'symlink';
  }

  return {
    env: { ZDOTDIR: zdotdir, CODEX_HOME: codexHome },
    codexHome,
    sourceCodexHome,
    zdotdir,
    authSymlinkPath,
    sourceAuthPath: authSymlinkPath ? sourceAuth : null,
    authMode,
    model: filtered.model,
    reasoningEffort: filtered.reasoningEffort,
  };
}

/** Fail loudly if Codex replaced or deleted the auth.json symlink via atomic write+rename. */
export function verifyCodexAuthLink(authSymlinkPath, sourceAuthPath = '~/.codex/auth.json') {
  if (!authSymlinkPath) return;
  let stat;
  try {
    stat = lstatSync(authSymlinkPath);
  } catch (error) {
    throw new Error(
      `Isolated Codex auth symlink ${authSymlinkPath} is missing (${error instanceof Error ? error.message : String(error)}). Source file: ${sourceAuthPath}.`,
      { cause: error }
    );
  }
  if (!stat.isSymbolicLink()) {
    throw new Error(
      `Isolated Codex auth symlink ${authSymlinkPath} was replaced with a regular file (a rotated token may be stored there instead of ${sourceAuthPath}).`
    );
  }
}

/** Every case under `casesDir`, validated; throws on a malformed case. */
export function loadCases(casesDir) {
  if (!existsSync(casesDir)) throw new Error(`No cases directory at ${casesDir}`);
  return readdirSync(casesDir, { withFileTypes: true })
    .filter(entry => entry.isDirectory())
    .map(entry => loadCase(path.join(casesDir, entry.name)))
    .sort((left, right) => left.id.localeCompare(right.id));
}

function loadCase(caseDir) {
  const spec = JSON.parse(readFileSync(path.join(caseDir, 'case.json'), 'utf8'));
  const problems = [];
  if (typeof spec.id !== 'string' || !CASE_ID.test(spec.id)) problems.push('id');
  if (spec.id !== path.basename(caseDir)) problems.push('id must match the folder name');
  for (const key of ['suite', 'language', 'prompt']) {
    if (typeof spec[key] !== 'string' || spec[key].trim() === '') problems.push(key);
  }
  if (!Array.isArray(spec.verify) || spec.verify.length === 0 || !spec.verify.every(isText)) {
    problems.push('verify');
  }
  for (const folder of ['project', 'solution', 'verify']) {
    if (!existsSync(path.join(caseDir, folder))) problems.push(`${folder}/`);
  }
  if (spec.workbench === true) {
    for (const entry of ['workbench.json', 'evidence/']) {
      if (!existsSync(path.join(caseDir, entry))) problems.push(entry);
    }
  }
  if (spec.ephemeralPort !== undefined && typeof spec.ephemeralPort !== 'boolean') problems.push('ephemeralPort');
  if (spec.homeCourt !== undefined && typeof spec.homeCourt !== 'boolean') problems.push('homeCourt');
  if (spec.ephemeralPort === true && !treeMentions(path.join(caseDir, 'project'), BENCH_PORT_TOKEN)) {
    problems.push(`project must use ${BENCH_PORT_TOKEN}`);
  }
  if (typeof spec.prompt === 'string') problems.push(...oneSidedPromptReferences(spec.prompt, caseDir));
  if (problems.length > 0) {
    throw new Error(`Invalid case ${caseDir}: ${problems.join(', ')}`);
  }
  return { ...spec, dir: caseDir };
}

// The lingua condition reads evidence through MCP and the shell condition through evidence/ files,
// so a prompt naming either channel hands one condition a hint the other cannot use.
const CHANNEL_WORDS = /\b(lingua|workbench|mcp|pasted?)\b/iu;

function oneSidedPromptReferences(prompt, caseDir) {
  const problems = [];
  const channel = CHANNEL_WORDS.exec(prompt);
  if (channel) problems.push(`prompt names the ${channel[1].toLowerCase()} channel`);
  const evidenceDir = path.join(caseDir, 'evidence');
  if (existsSync(evidenceDir)) {
    for (const name of ['evidence', ...readdirSync(evidenceDir)]) {
      if (prompt.includes(name)) problems.push(`prompt names shell-only evidence ${name}`);
    }
  }
  return problems;
}

/** Folders staged into a run's work tree: workbench evidence reaches the shell condition as plain files. */
export function stagedFolders(item, condition) {
  const folders = [path.join(item.dir, 'project')];
  if (item.workbench === true && condition === 'shell') folders.push(path.join(item.dir, 'evidence'));
  return folders;
}

function listFiles(dir) {
  return readdirSync(dir, { withFileTypes: true, recursive: true })
    .filter(entry => entry.isFile())
    .map(entry => path.join(entry.parentPath, entry.name));
}

function treeMentions(dir, text) {
  return existsSync(dir) && listFiles(dir).some(file => readFileSync(file, 'utf8').includes(text));
}

/** A free loopback port, found in a child process so callers stay synchronous. */
export function freeLoopbackPort() {
  const probe = spawnSync(
    process.execPath,
    ['-e', "const s=require('node:net').createServer();s.listen(0,'127.0.0.1',()=>{console.log(s.address().port);s.close()})"],
    { encoding: 'utf8' }
  );
  const port = Number(probe.stdout.trim());
  if (!Number.isInteger(port) || port <= 0) throw new Error(`could not find a free port: ${probe.stderr}`);
  return port;
}

/** Replaces the port token in every file of a staged work tree. */
export function injectBenchPort(workDir, port) {
  for (const file of listFiles(workDir)) {
    const text = readFileSync(file, 'utf8');
    if (text.includes(BENCH_PORT_TOKEN)) writeFileSync(file, text.replaceAll(BENCH_PORT_TOKEN, String(port)));
  }
}

function isText(value) {
  return typeof value === 'string' && value.length > 0;
}

/** One entry per case × agent × condition × repetition, in a stable order. */
export function buildMatrix(cases, { agents, conditions, reps, suite, caseIds }) {
  const selected = cases.filter(
    item =>
      (suite === undefined || item.suite === suite) &&
      (caseIds === undefined || caseIds.includes(item.id))
  );
  const runs = [];
  for (const item of selected) {
    for (const agent of agents) {
      for (const condition of conditions) {
        for (let rep = 1; rep <= reps; rep += 1) runs.push({ case: item, agent, condition, rep });
      }
    }
  }
  return runs;
}

/**
 * A per-run HOME for agy, which keeps its config, MCP servers, memory and
 * conversations under ~/.gemini. Only the keychain is linked in, because macOS
 * finds the login keychain through HOME and agy's sign-in lives there.
 */
export function prepareAgyHome(runDir, realHome = os.homedir()) {
  const home = path.join(runDir, 'agy-home');
  mkdirSync(path.join(home, 'Library'), { recursive: true });
  symlinkSync(path.join(realHome, 'Library/Keychains'), path.join(home, 'Library/Keychains'));
  return { HOME: home };
}

/**
 * Command line for one headless agent run. All agents get the same prompt;
 * only the lingua condition adds the skill (Claude through --plugin-dir,
 * Codex and agy through work-tree .agents/ copies, openai-compat via --skill-file).
 */
export function agentCommand({
  agent,
  condition,
  prompt,
  workDir,
  skillsDir,
  model,
  bare,
  mcpBridge,
  baseUrl,
  apiKeyEnv,
  openAiAgentScript,
}) {
  if (agent === 'claude') {
    const allowedTools = mcpBridge
      ? 'Bash,Read,Edit,Write,Glob,Grep,mcp__lingua__*'
      : 'Bash,Read,Edit,Write,Glob,Grep';
    const args = [
      '-p',
      prompt,
      '--output-format',
      'stream-json',
      '--verbose',
      '--no-session-persistence',
      '--strict-mcp-config',
      '--setting-sources',
      'project',
      '--allowedTools',
      allowedTools,
    ];
    if (mcpBridge) {
      args.push(
        '--mcp-config',
        JSON.stringify({
          mcpServers: {
            lingua: {
              command: mcpBridge.nodePath,
              args: [mcpBridge.cliBundle, 'mcp'],
              env: { LINGUA_LOCAL_MCP_SESSION_FILE: mcpBridge.sessionFile },
            },
          },
        })
      );
    }
    if (bare) args.push('--bare');
    if (withLingua(condition)) args.push('--plugin-dir', skillsDir);
    if (model) args.push('--model', model);
    return { command: 'claude', args };
  }
  if (agent === 'codex') {
    const args = [
      'exec',
      '--json',
      '--sandbox',
      'workspace-write',
      '--skip-git-repo-check',
      '--ephemeral',
      '--ignore-rules',
      '-C',
      workDir,
    ];
    if (mcpBridge) {
      args.push(
        '-c',
        `mcp_servers.${BENCH_MCP_SERVER}.command=${JSON.stringify(mcpBridge.nodePath)}`,
        '-c',
        `mcp_servers.${BENCH_MCP_SERVER}.args=${JSON.stringify([mcpBridge.cliBundle, 'mcp', '--session-file', mcpBridge.sessionFile])}`,
        '-c',
        `mcp_servers.${BENCH_MCP_SERVER}.enabled=true`
      );
    }
    if (model) args.push('--model', model);
    args.push('--', prompt);
    return { command: 'codex', args };
  }
  if (agent === 'agy') {
    const args = [
      '-p',
      prompt,
      '--model',
      model || DEFAULT_AGY_MODEL,
      '--output-format',
      'stream-json',
      '--no-server',
      '--dangerously-skip-permissions',
      '--sandbox',
    ];
    return { command: 'agy', args };
  }
  if (agent === 'openai-compat') {
    const args = [
      openAiAgentScript,
      '--model',
      model || '',
      '--cwd',
      workDir,
      '--prompt',
      prompt,
      ...(baseUrl ? ['--base-url', baseUrl] : []),
      ...(apiKeyEnv ? ['--api-key-env', apiKeyEnv] : []),
      ...(withLingua(condition) ? ['--skill-file', path.join(skillsDir, 'lingua-verify/SKILL.md')] : []),
      ...(mcpBridge
        ? [
            '--mcp-node',
            mcpBridge.nodePath,
            '--mcp-cli',
            mcpBridge.cliBundle,
            '--mcp-session-file',
            mcpBridge.sessionFile,
          ]
        : []),
    ];
    return { command: process.execPath, args };
  }
  throw new Error(`Unknown agent ${agent}`);
}

function parseLines(stdout) {
  const events = [];
  for (const line of stdout.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed.startsWith('{')) continue;
    try {
      events.push(JSON.parse(trimmed));
    } catch {
      // Agents may interleave non-JSON diagnostics; they carry no metrics.
    }
  }
  return events;
}

/** Tool calls, lingua calls, tokens and cost from `claude -p --output-format stream-json`. */
export function claudeMetrics(stdout) {
  const metrics = emptyMetrics();
  const pendingLinguaIds = new Map();
  for (const event of parseLines(stdout)) {
    if (event.type === 'system' && event.subtype === 'init' && typeof event.model === 'string') {
      metrics.model = event.model;
    }
    if (event.type === 'assistant' && Array.isArray(event.message?.content)) {
      for (const block of event.message.content) {
        if (block?.type !== 'tool_use') continue;
        metrics.toolCalls += 1;
        if (typeof block.name === 'string' && block.name.startsWith('mcp__lingua__')) {
          metrics.mcpCalls += 1;
          metrics.linguaCalls += 1;
        }
        const command = block.input?.command;
        if (isLinguaCommand(command)) {
          if (typeof block.id === 'string' && block.id.length > 0) {
            pendingLinguaIds.set(block.id, true);
          } else {
            metrics.linguaCalls += 1;
          }
        }
      }
    }
    if (event.type === 'user' && Array.isArray(event.message?.content)) {
      for (const block of event.message.content) {
        if (block?.type !== 'tool_result' || !pendingLinguaIds.has(block.tool_use_id)) continue;
        if (isLinguaMissingOutput(toolResultText(block.content))) {
          pendingLinguaIds.set(block.tool_use_id, false);
        }
      }
    }
    if (event.type === 'result') {
      const usage = event.usage ?? {};
      metrics.inputTokens =
        (usage.input_tokens ?? 0) +
        (usage.cache_read_input_tokens ?? 0) +
        (usage.cache_creation_input_tokens ?? 0);
      metrics.outputTokens = usage.output_tokens ?? 0;
      metrics.costUsd = typeof event.total_cost_usd === 'number' ? event.total_cost_usd : null;
      metrics.agentTurns = typeof event.num_turns === 'number' ? event.num_turns : null;
      metrics.agentError = event.is_error === true;
    }
  }
  for (const counted of pendingLinguaIds.values()) {
    if (counted) metrics.linguaCalls += 1;
  }
  return metrics;
}

/** Tool calls, lingua calls and tokens from `codex exec --json`. */
export function codexMetrics(stdout) {
  const metrics = emptyMetrics();
  let turns = 0;
  for (const event of parseLines(stdout)) {
    if (event.type === 'item.completed' && event.item?.type === 'command_execution') {
      metrics.toolCalls += 1;
      if (
        isLinguaCommand(event.item.command) &&
        event.item.exit_code !== 127 &&
        !isLinguaMissingOutput(event.item.aggregated_output)
      ) {
        metrics.linguaCalls += 1;
      }
    }
    if (event.type === 'item.completed' && event.item?.type === 'mcp_tool_call') {
      metrics.toolCalls += 1;
      if (event.item.server === BENCH_MCP_SERVER) {
        metrics.mcpCalls += 1;
        metrics.linguaCalls += 1;
      }
    }
    if (event.type === 'item.completed' && event.item?.type === 'file_change') metrics.toolCalls += 1;
    if (event.type === 'turn.completed') {
      turns += 1;
      metrics.inputTokens += event.usage?.input_tokens ?? 0;
      metrics.outputTokens += event.usage?.output_tokens ?? 0;
    }
    if (event.type === 'turn.failed' || event.type === 'error') metrics.agentError = true;
  }
  metrics.agentTurns = turns;
  return metrics;
}

/** Tool calls, lingua calls, mcp calls and tokens from `agy -p --output-format stream-json`. */
export function agyMetrics(stdout) {
  const metrics = emptyMetrics();
  let sawResult = false;
  for (const event of parseLines(stdout)) {
    if (event.event === 'init' && typeof event.init?.model === 'string') {
      metrics.model = event.init.model;
    }
    const update = event.event === 'step_update' ? event.step_update : null;
    if (update?.state === 'DONE' && update.step_type === 'tool') {
      metrics.toolCalls += 1;
      const params = update.tool_info?.parameters ?? {};
      if (update.tool_name === 'call_mcp_tool') {
        if (params.ServerName === `${AGY_BENCH_PLUGIN}_${BENCH_MCP_SERVER}`) {
          metrics.mcpCalls += 1;
          metrics.linguaCalls += 1;
        }
      } else if (update.tool_name === 'run_command') {
        const command = params.CommandLine ?? params.command;
        if (isLinguaCommand(command) && !isLinguaMissingOutput(update.tool_info?.output)) {
          metrics.linguaCalls += 1;
        }
      }
    }
    if (event.event === 'result' && event.result) {
      const usage = event.result.usage ?? {};
      metrics.inputTokens = (usage.input_tokens ?? 0) + (usage.cache_read_tokens ?? 0);
      metrics.outputTokens = usage.output_tokens ?? 0;
      metrics.agentTurns = typeof event.result.num_turns === 'number' ? event.result.num_turns : null;
      metrics.agentError = event.result.status !== 'SUCCESS';
      sawResult = true;
    }
  }
  if (!sawResult) metrics.agentError = true;
  return metrics;
}

/**
 * Summary metrics emitted by `scripts/lib/benchOpenAiAgent.mjs`. Without a final
 * `result` event the run died early: count its turn and tool events and mark it failed.
 */
export function openAiCompatMetrics(stdout) {
  const metrics = emptyMetrics();
  let sawResult = false;
  for (const event of parseLines(stdout)) {
    if (event.event === 'init' && typeof event.model === 'string') metrics.model = event.model;
    if (event.event === 'turn') {
      metrics.inputTokens += event.promptTokens ?? 0;
      metrics.outputTokens += event.completionTokens ?? 0;
      metrics.agentTurns = event.turn ?? metrics.agentTurns;
    }
    if (event.event === 'tool_call') {
      metrics.toolCalls += 1;
      if (event.isMcp === true) metrics.mcpCalls += 1;
      if (event.isLingua === true) metrics.linguaCalls += 1;
    }
    if (event.event === 'tool_call_retracted') metrics.linguaCalls = Math.max(0, metrics.linguaCalls - 1);
    if (event.event === 'result') {
      sawResult = true;
      if (typeof event.model === 'string') metrics.model = event.model;
      metrics.toolCalls = event.toolCalls ?? 0;
      metrics.linguaCalls = event.linguaCalls ?? 0;
      metrics.mcpCalls = event.mcpCalls ?? 0;
      metrics.inputTokens = event.inputTokens ?? 0;
      metrics.outputTokens = event.outputTokens ?? 0;
      metrics.agentTurns = typeof event.agentTurns === 'number' ? event.agentTurns : null;
      metrics.agentError = event.agentError === true;
    }
  }
  if (!sawResult) metrics.agentError = true;
  return metrics;
}

function emptyMetrics() {
  return {
    model: null,
    toolCalls: 0,
    linguaCalls: 0,
    mcpCalls: 0,
    inputTokens: 0,
    outputTokens: 0,
    costUsd: null,
    agentTurns: null,
    agentError: false,
  };
}

function escapeRegExp(text) {
  return text.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
}

function normalizeDir(dir) {
  if (!dir) return null;
  const resolved = path.resolve(dir);
  try {
    return realpathSync(resolved);
  } catch {
    return resolved;
  }
}

function isInsideDir(candidatePath, allowedDirs) {
  const candidateDir = path.dirname(path.resolve(candidatePath));
  if (allowedDirs.has(candidateDir)) return true;
  try {
    return allowedDirs.has(path.dirname(realpathSync(candidatePath)));
  } catch {
    return false;
  }
}

/**
 * Scan an agent's JSONL event stream for external `lingua` binaries or reads
 * under real user config/memory directories.
 */
export function detectContamination({ agent, stdout, binDir, realHome = os.homedir(), sourceCodexHome }) {
  const reasons = new Set();
  const allowedBinDirs = new Set();
  if (binDir) {
    allowedBinDirs.add(path.resolve(binDir));
    const normalized = normalizeDir(binDir);
    if (normalized) allowedBinDirs.add(normalized);
  }
  const home = realHome.replace(/\/+$/u, '');
  const escapedHome = escapeRegExp(home);
  // agy runs with a scratch HOME, so `~/` and `$HOME/` refer to its isolated home rather than realHome.
  // A closing quote may sit between the home reference and the slash, as in "$HOME"/.codex.
  const homePrefixes =
    agent === 'agy'
      ? [`${escapedHome}["']?\\/`]
      : [`${escapedHome}["']?\\/`, '~\\/', '\\$HOME["\']?\\/', '\\$\\{HOME\\}["\']?\\/'];
  const configTargets = [
    '\\.codex(?=$|[^\\w.-])',
    '\\.claude(?:\\.json(?=$|[^\\w.-])|(?=$|[^\\w.-]))',
    '\\.gemini(?=$|[^\\w.-])',
    '\\.agents(?=$|[^\\w.-])',
    'CLAUDE\\.md(?=$|[^\\w.-])',
  ];
  const leakBranches = [`(?:${homePrefixes.join('|')})(?:${configTargets.join('|')})`];
  if (sourceCodexHome) {
    const resolvedCodex = path.resolve(sourceCodexHome).replace(/\/+$/u, '');
    if (resolvedCodex !== path.join(home, '.codex')) {
      leakBranches.push(`${escapeRegExp(resolvedCodex)}(?=$|[^\\w.-])`);
    }
  }
  const homeLeakPattern = new RegExp(`(?:^|[\\s:'"\`(=])(${leakBranches.join('|')})`, 'u');
  // Absolute lingua paths in command position, a quoted `zsh -lc` body included (not args like `grep foo "/repo/lingua"`).
  const absLinguaInCommand = new RegExp(
    String.raw`(?:^|[;&|\n(\x60'"])\s*${LINGUA_WRAPPER}*(\/(?:[^\s;&|()\x60'"]*\/)*lingua)(?=\s|$|[;&|)\x60])`,
    'gu'
  );
  const absLinguaResolvedLine = /(?:^|\n)\s*(?:lingua\s+is\s+(?:hashed\s+\()?)?(\/[^\s\n'")]+?\/lingua)\)?\s*(?=$|\n)/gu;
  const checkHomeLeak = text => {
    if (typeof text !== 'string' || text.length === 0) return;
    const match = homeLeakPattern.exec(text);
    if (match) reasons.add(`real-home-access:${match[1]}`);
  };

  const inspectCommand = command => {
    if (typeof command !== 'string' || command.length === 0) return;
    checkHomeLeak(command);
    absLinguaInCommand.lastIndex = 0;
    for (const match of command.matchAll(absLinguaInCommand)) {
      const binPath = match[1];
      if (!isInsideDir(binPath, allowedBinDirs)) {
        reasons.add(`external-lingua:${binPath}`);
      }
    }
  };

  const inspectOutput = (command, output) => {
    if (typeof output !== 'string' || output.length === 0) return;
    const checksPath = typeof command === 'string' && /(?:^|[\s;&|(\x60'"])(?:which|command\s+-[vV]|type)\s/u.test(command);
    if (!checksPath) return;
    const isListAll = /(?:^|[\s;&|(\x60'"])(?:which|type)\s+-a\b/u.test(command);
    absLinguaResolvedLine.lastIndex = 0;
    for (const match of output.matchAll(absLinguaResolvedLine)) {
      const binPath = match[1];
      if (!isInsideDir(binPath, allowedBinDirs)) {
        reasons.add(`external-lingua:${binPath}`);
      }
      if (isListAll) break;
    }
  };

  const inspectPathParams = params => {
    if (!params || typeof params !== 'object') return;
    for (const key of ['file_path', 'path', 'Path', 'AbsolutePath', 'TargetFile', 'DirectoryPath', 'SearchPath']) {
      checkHomeLeak(params[key]);
    }
  };

  const claudeCommands = new Map();
  for (const event of parseLines(stdout)) {
    if (agent === 'claude') {
      if (event.type === 'assistant' && Array.isArray(event.message?.content)) {
        for (const block of event.message.content) {
          if (block?.type !== 'tool_use') continue;
          inspectCommand(block.input?.command);
          inspectPathParams(block.input);
          if (typeof block.id === 'string' && typeof block.input?.command === 'string') {
            claudeCommands.set(block.id, block.input.command);
          }
        }
      }
      if (event.type === 'user' && Array.isArray(event.message?.content)) {
        for (const block of event.message.content) {
          if (block?.type !== 'tool_result') continue;
          inspectOutput(claudeCommands.get(block.tool_use_id), toolResultText(block.content));
        }
      }
    } else if (agent === 'codex') {
      if (event.type === 'item.completed' && event.item?.type === 'command_execution') {
        inspectCommand(event.item.command);
        inspectOutput(event.item.command, event.item.aggregated_output);
      } else if (event.type === 'item.completed' && event.item?.type === 'file_change') {
        checkHomeLeak(event.item.path);
        if (Array.isArray(event.item.changes)) {
          for (const change of event.item.changes) checkHomeLeak(change?.path);
        }
      }
    } else if (agent === 'agy') {
      const update = event.event === 'step_update' ? event.step_update : null;
      if (update?.state === 'DONE' && update.step_type === 'tool') {
        const params = update.tool_info?.parameters ?? {};
        const command = params.CommandLine ?? params.command;
        inspectCommand(command);
        inspectPathParams(params);
        inspectOutput(command, update.tool_info?.output);
      }
    } else if (agent === 'openai-compat') {
      if (event.event === 'tool_call') {
        inspectCommand(event.command);
        inspectPathParams(event.args);
        inspectOutput(event.command, event.output);
      }
    }
  }

  return { contaminated: reasons.size > 0, reasons: [...reasons] };
}

function median(values) {
  const clean = values.filter(value => typeof value === 'number' && Number.isFinite(value));
  if (clean.length === 0) return null;
  const sorted = clean.sort((left, right) => left - right);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0 ? (sorted[middle - 1] + sorted[middle]) / 2 : sorted[middle];
}

function finiteRange(values) {
  const clean = values.filter(value => typeof value === 'number' && Number.isFinite(value));
  if (clean.length === 0) return { min: null, max: null };
  return { min: Math.min(...clean), max: Math.max(...clean) };
}

/** One row per agent × condition: success rate, medians and ranges across clean (non-contaminated) runs. */
export function summarize(records) {
  const groups = new Map();
  for (const record of records) {
    if (record.contaminated === true) continue;
    const key = `${record.agent}\u0000${record.condition}`;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(record);
  }
  return [...groups.entries()]
    .map(([key, rows]) => {
      const [agent, condition] = key.split('\u0000');
      const inputTokens = rows.map(row => row.inputTokens);
      const seconds = rows.map(row => (typeof row.durationMs === 'number' ? row.durationMs / 1000 : null));
      const tokenRange = finiteRange(inputTokens);
      const secondRange = finiteRange(seconds);
      return {
        agent,
        condition,
        runs: rows.length,
        successRate: rows.filter(row => row.success).length / rows.length,
        medianToolCalls: median(rows.map(row => row.toolCalls)),
        medianInputTokens: median(inputTokens),
        minInputTokens: tokenRange.min,
        maxInputTokens: tokenRange.max,
        medianOutputTokens: median(rows.map(row => row.outputTokens)),
        medianSeconds: median(seconds),
        minSeconds: secondRange.min,
        maxSeconds: secondRange.max,
        runsUsingLingua: rows.filter(row => row.linguaCalls > 0).length,
        runsUsingMcp: rows.filter(row => (row.mcpCalls ?? 0) > 0).length,
      };
    })
    .sort((left, right) => `${left.agent}${left.condition}`.localeCompare(`${right.agent}${right.condition}`));
}

/**
 * Qualification gate: a case qualifies for a decision suite when, on clean non-error `shell`
 * runs, at least `minAgents` agents with `>= minRuns` runs score `<= maxSuccessRate` or have
 * median tool calls `>= minMedianToolCalls`.
 */
export function evaluateQualification(
  records,
  { minAgents = 2, minRuns = 3, maxSuccessRate = 2 / 3, minMedianToolCalls = 8, homeCourtIds = new Set() } = {}
) {
  const isHomeCourt = record =>
    record.homeCourt === true || (record.homeCourt === undefined && homeCourtIds.has(record.case));
  const byCase = new Map();
  for (const record of records) {
    if (record.condition !== 'shell' || isHomeCourt(record)) continue;
    const caseId = record.case;
    if (!byCase.has(caseId)) byCase.set(caseId, new Map());
    if (record.contaminated === true || record.agentError === true || record.timedOut === true) continue;
    const byAgent = byCase.get(caseId);
    if (!byAgent.has(record.agent)) byAgent.set(record.agent, []);
    byAgent.get(record.agent).push(record);
  }
  return [...byCase.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([caseId, byAgent]) => {
      const agents = [...byAgent.entries()]
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([agent, rows]) => {
          const passed = rows.filter(row => row.success).length;
          const successRate = passed / rows.length;
          const toolCalls = rows.map(row => row.toolCalls);
          const medianToolCalls = median(toolCalls);
          const range = finiteRange(toolCalls);
          const hasMinRuns = rows.length >= minRuns;
          const hard =
            hasMinRuns &&
            (successRate <= maxSuccessRate || (medianToolCalls !== null && medianToolCalls >= minMedianToolCalls));
          return {
            agent,
            runs: rows.length,
            passed,
            successRate,
            medianToolCalls,
            minToolCalls: range.min,
            maxToolCalls: range.max,
            hard,
          };
        });
      const hardAgents = agents.filter(entry => entry.hard).length;
      const enoughRunAgents = agents.filter(entry => entry.runs >= minRuns).length;
      const qualified = hardAgents >= minAgents;
      const status =
        agents.length === 0
          ? 'NO_CLEAN_RUNS'
          : qualified
            ? 'QUALIFIED'
            : agents.length < minAgents
              ? 'NEEDS_AGENTS'
              : enoughRunAgents < minAgents
                ? 'INSUFFICIENT_DATA'
                : 'TOO_EASY';
      return { caseId, agents, hardAgents, qualified, status };
    });
}
