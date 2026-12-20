import { spawn } from 'node:child_process';
import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { createServer } from 'node:http';
import { createServer as createNetServer } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  agentCommand,
  agyMetrics,
  buildMatrix,
  claudeMetrics,
  codexIsolatedConfig,
  codexMetrics,
  detectContamination,
  evaluateQualification,
  freeLoopbackPort,
  injectBenchPort,
  isLinguaCommand,
  isLinguaMissingOutput,
  loadCases,
  openAiCompatMetrics,
  prepareAgyHome,
  prepareCodexEnv,
  stagedFolders,
  summarize,
  validateCodexSetup,
  verifyCodexAuthLink,
  withLingua,
} from '../../scripts/lib/benchAgentic.mjs';
import { disposeBenchMcpBundle, startBenchMcpFixture } from '../../scripts/lib/benchMcpFixture.mjs';
import { runWorkspaceTool } from '../../scripts/lib/benchWorkspaceTools.mjs';

const repoRoot = path.resolve(__dirname, '../..');
const casesDir = path.join(repoRoot, 'bench/agentic/cases');
const temps: string[] = [];

function tempCases(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'bench-cases-'));
  temps.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of temps.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const jsonl = (...events: unknown[]): string => events.map(event => JSON.stringify(event)).join('\n');

describe('agentic benchmark cases', () => {
  it('loads every committed case with its prompt, verifier and folders', () => {
    const cases = loadCases(casesDir);
    expect(cases.map(item => item.id)).toEqual([
      'go-batch-split',
      'js-weekly-report',
      'mcp-march-orders',
      'mcp-paused-discount',
      'mcp-recorded-timeline-routing',
      'neg-py-dedupe',
      'py-order-items',
      'trace-async-shard-race',
      'trace-billing-pipeline',
      'trace-stream-settlement',
      'trace-ts-audit-pipeline',
      'ts-csv-totals',
      'wf-capsule-regression',
      'wf-http-contract-fix',
      'wf-project-contracts',
      'wf-timeline-bug',
    ]);
    expect(cases.filter(item => item.suite === 'workflow')).toHaveLength(4);
    expect(cases.filter(item => item.suite === 'trace')).toHaveLength(4);
    expect(cases.find(item => item.id === 'wf-project-contracts')?.homeCourt).toBe(true);
    for (const item of cases) {
      expect(item.prompt.length).toBeGreaterThan(20);
      expect(item.verify.length).toBeGreaterThan(0);
    }
  });

  it('rejects a case whose id does not match its folder', () => {
    const root = tempCases();
    const dir = path.join(root, 'right-name');
    for (const folder of ['project', 'solution', 'verify']) mkdirSync(path.join(dir, folder), { recursive: true });
    writeFileSync(
      path.join(dir, 'case.json'),
      JSON.stringify({ id: 'wrong-name', suite: 'debug', language: 'js', prompt: 'fix it', verify: ['node', 'v.mjs'] })
    );
    expect(() => loadCases(root)).toThrow(/id must match the folder name/u);
  });

  it('rejects a workbench case without workbench.json', () => {
    const root = tempCases();
    const dir = path.join(root, 'wb-missing');
    for (const folder of ['project', 'solution', 'verify']) mkdirSync(path.join(dir, folder), { recursive: true });
    writeFileSync(
      path.join(dir, 'case.json'),
      JSON.stringify({
        id: 'wb-missing',
        suite: 'mcp',
        language: 'python',
        workbench: true,
        prompt: 'fix it',
        verify: ['python3', 'v.py'],
      })
    );
    expect(() => loadCases(root)).toThrow(/workbench\.json/u);
  });

  it('gives the shell condition the workbench evidence as files, and only the shell condition', () => {
    const workbenchCases = loadCases(casesDir).filter(item => item.workbench === true);
    expect(workbenchCases.map(item => item.id)).toEqual([
      'mcp-march-orders',
      'mcp-paused-discount',
      'mcp-recorded-timeline-routing',
      'wf-timeline-bug',
    ]);
    for (const item of workbenchCases) {
      const evidence = path.join(item.dir, 'evidence');
      expect(readdirSync(evidence).length).toBeGreaterThan(0);
      expect(stagedFolders(item, 'shell')).toEqual([path.join(item.dir, 'project'), evidence]);
      expect(stagedFolders(item, 'lingua')).toEqual([path.join(item.dir, 'project')]);
    }
    const plain = loadCases(casesDir).find(item => item.id === 'neg-py-dedupe')!;
    expect(stagedFolders(plain, 'shell')).toEqual([path.join(plain.dir, 'project')]);
  });

  it('rejects an ephemeral-port case whose project never uses the port token', () => {
    const root = tempCases();
    const dir = path.join(root, 'port-case');
    for (const folder of ['project', 'solution', 'verify']) mkdirSync(path.join(dir, folder), { recursive: true });
    writeFileSync(path.join(dir, 'project', 'server.mjs'), 'listen(48123)');
    writeFileSync(
      path.join(dir, 'case.json'),
      JSON.stringify({
        id: 'port-case',
        suite: 'workflow',
        language: 'javascript',
        prompt: 'fix the server please',
        verify: ['node', 'v.mjs'],
        ephemeralPort: true,
      })
    );
    expect(() => loadCases(root)).toThrow(/__BENCH_PORT__/u);
  });

  it('gives each wf-http-contract-fix work tree its own port, so a leftover server on the old one is never reached', async () => {
    const item = loadCases(casesDir).find(entry => entry.id === 'wf-http-contract-fix')!;
    expect(item.ephemeralPort).toBe(true);
    const staged = (): string => {
      const dir = mkdtempSync(path.join(os.tmpdir(), 'bench-port-'));
      temps.push(dir);
      cpSync(path.join(item.dir, 'project'), dir, { recursive: true });
      cpSync(path.join(item.dir, 'solution'), dir, { recursive: true });
      return dir;
    };
    const first = staged();
    const second = staged();
    const firstPort = freeLoopbackPort();
    injectBenchPort(first, firstPort);
    injectBenchPort(second, firstPort + 1);

    for (const [dir, port] of [
      [first, firstPort],
      [second, firstPort + 1],
    ] as const) {
      for (const file of ['health', 'quote']) {
        const contract = JSON.parse(readFileSync(path.join(dir, `.lingua/http/${file}.json`), 'utf8'));
        expect(contract.url).toContain(`127.0.0.1:${port}/`);
      }
      expect(readFileSync(path.join(dir, 'server.mjs'), 'utf8')).not.toContain('__BENCH_PORT__');
    }

    const { BENCH_PORT: _ignored, ...inherited } = process.env;
    const child = spawn(process.execPath, ['server.mjs'], { cwd: first, env: inherited, stdio: 'ignore' });
    try {
      let status = 0;
      for (let attempt = 0; attempt < 50 && status === 0; attempt += 1) {
        status = await fetch(`http://127.0.0.1:${firstPort}/api/health`).then(
          response => response.status,
          async () => {
            await new Promise(resolve => setTimeout(resolve, 100));
            return 0;
          }
        );
      }
      expect(status).toBe(200);
    } finally {
      child.kill('SIGKILL');
    }
  });

  it('keeps the wf-timeline-bug shell evidence identical to the recorded timeline the workbench serves', () => {
    const dir = path.join(casesDir, 'wf-timeline-bug');
    const workbench = JSON.parse(readFileSync(path.join(dir, 'workbench.json'), 'utf8'));
    const evidence = JSON.parse(readFileSync(path.join(dir, 'evidence/timeline.json'), 'utf8'));
    expect(evidence).toEqual(workbench.tabDetails[0].timeline);
  });

  const writeWorkbenchCase = (prompt: string, evidenceFile = 'paused_frame.json') => {
    const root = tempCases();
    const dir = path.join(root, 'wb-case');
    for (const folder of ['project', 'solution', 'verify', 'evidence']) {
      mkdirSync(path.join(dir, folder), { recursive: true });
    }
    writeFileSync(path.join(dir, 'workbench.json'), '{}');
    writeFileSync(path.join(dir, 'evidence', evidenceFile), '{}');
    writeFileSync(
      path.join(dir, 'case.json'),
      JSON.stringify({ id: 'wb-case', suite: 'mcp', language: 'js', workbench: true, prompt, verify: ['node', 'v.mjs'] })
    );
    return root;
  };

  it.each([
    ['Check the Lingua workbench and fix the total.', /lingua channel/u],
    ['The input I pasted is wrong; fix the parser.', /pasted channel/u],
    ['Read paused_frame.json and fix the total.', /shell-only evidence paused_frame\.json/u],
    ['Look in evidence/ and fix the total.', /shell-only evidence evidence/u],
  ])('rejects a prompt only one condition can act on: %s', (prompt, problem) => {
    expect(() => loadCases(writeWorkbenchCase(prompt))).toThrow(problem);
  });

  it('rejects a workbench case without shell evidence', () => {
    const root = writeWorkbenchCase('The paused frame is available to you; fix the total.');
    rmSync(path.join(root, 'wb-case', 'evidence'), { recursive: true });
    expect(() => loadCases(root)).toThrow(/evidence\//u);
    expect(() => loadCases(writeWorkbenchCase('The paused frame is available to you; fix the total.'))).not.toThrow();
  });
});

describe('agentic benchmark matrix', () => {
  const cases = [
    { id: 'a', suite: 'debug' },
    { id: 'b', suite: 'data' },
  ] as never[];

  it('crosses cases, agents, conditions and repetitions in a stable order', () => {
    const runs = buildMatrix(cases, { agents: ['claude', 'codex'], conditions: ['shell', 'lingua'], reps: 2 });
    expect(runs).toHaveLength(16);
    expect(runs.slice(0, 3).map(run => [run.case.id, run.agent, run.condition, run.rep])).toEqual([
      ['a', 'claude', 'shell', 1],
      ['a', 'claude', 'shell', 2],
      ['a', 'claude', 'lingua', 1],
    ]);
  });

  it('filters by suite and case id, and returns nothing for an unknown suite', () => {
    const options = { agents: ['claude'], conditions: ['shell'], reps: 1 };
    expect(buildMatrix(cases, { ...options, suite: 'data' }).map(run => run.case.id)).toEqual(['b']);
    expect(buildMatrix(cases, { ...options, caseIds: ['a'] }).map(run => run.case.id)).toEqual(['a']);
    expect(buildMatrix(cases, { ...options, suite: 'missing' })).toEqual([]);
  });
});

describe('agentic benchmark commands', () => {
  const base = { prompt: 'Fix it', workDir: '/w', skillsDir: '/repo/skills' };

  it('loads the skill for Claude only in the lingua condition', () => {
    const shell = agentCommand({ ...base, agent: 'claude', condition: 'shell' });
    const lingua = agentCommand({ ...base, agent: 'claude', condition: 'lingua' });
    expect(shell.args).not.toContain('--plugin-dir');
    expect(lingua.args).toEqual(expect.arrayContaining(['--plugin-dir', '/repo/skills']));
    expect(lingua.args).toEqual(expect.arrayContaining(['--setting-sources', 'project', '--strict-mcp-config']));
    expect(agentCommand({ ...base, agent: 'claude', condition: 'shell', bare: true }).args).toContain('--bare');
  });

  it('runs Codex isolated with ephemeral/ignore-rules flags and prompt last', () => {
    const { command, args } = agentCommand({
      ...base,
      prompt: '- Fix leading dash prompt',
      agent: 'codex',
      condition: 'lingua',
      model: 'm',
    });
    expect(command).toBe('codex');
    expect(args).toEqual(
      expect.arrayContaining(['exec', '--json', '--sandbox', 'workspace-write', '--ephemeral', '--ignore-rules', '-C', '/w', '--model', 'm'])
    );
    expect(args.some(arg => arg.includes('.enabled=false'))).toBe(false);
    expect(args.slice(-2)).toEqual(['--', '- Fix leading dash prompt']);
  });

  it('wires the mcp bridge for Claude and Codex without re-enabling unrelated servers', () => {
    const mcpBridge = { nodePath: '/node', cliBundle: '/cli.cjs', sessionFile: '/tmp/session.json' };
    const claude = agentCommand({ ...base, agent: 'claude', condition: 'lingua', mcpBridge });
    const mcpConfigIndex = claude.args.indexOf('--mcp-config');
    expect(mcpConfigIndex).toBeGreaterThan(-1);
    expect(JSON.parse(claude.args[mcpConfigIndex + 1]!)).toEqual({
      mcpServers: {
        lingua: {
          command: '/node',
          args: ['/cli.cjs', 'mcp'],
          env: { LINGUA_LOCAL_MCP_SESSION_FILE: '/tmp/session.json' },
        },
      },
    });
    expect(claude.args[claude.args.indexOf('--allowedTools') + 1]).toContain('mcp__lingua__*');
    expect(claude.args).toContain('--strict-mcp-config');

    const codex = agentCommand({
      ...base,
      agent: 'codex',
      condition: 'lingua',
      mcpBridge,
    });
    expect(codex.args.some(arg => arg.includes('.enabled=false'))).toBe(false);
    expect(codex.args.some(arg => arg.startsWith('mcp_servers.lingua.command'))).toBe(false);
    expect(codex.args).toContain('mcp_servers.lingua_bench.command="/node"');
    expect(codex.args).toContain(
      'mcp_servers.lingua_bench.args=["/cli.cjs","mcp","--session-file","/tmp/session.json"]'
    );
    expect(codex.args).toContain('mcp_servers.lingua_bench.enabled=true');
  });

  it('builds agy and openai-compat commands with model defaults and skill/MCP wiring', () => {
    const agy = agentCommand({ ...base, agent: 'agy', condition: 'lingua' });
    expect(agy.command).toBe('agy');
    expect(agy.args).toEqual(
      expect.arrayContaining(['-p', 'Fix it', '--model', 'gemini-4-neon-medium', '--output-format', 'stream-json', '--no-server', '--sandbox'])
    );

    const openAi = agentCommand({
      ...base,
      agent: 'openai-compat',
      condition: 'lingua',
      model: 'qwen3-coder',
      baseUrl: 'http://127.0.0.1:11434/v1',
      openAiAgentScript: '/repo/scripts/lib/benchOpenAiAgent.mjs',
      mcpBridge: { nodePath: '/node', cliBundle: '/cli.cjs', sessionFile: '/tmp/s.json' },
    });
    expect(openAi.command).toBe(process.execPath);
    expect(openAi.args).toEqual(
      expect.arrayContaining([
        '/repo/scripts/lib/benchOpenAiAgent.mjs',
        '--model',
        'qwen3-coder',
        '--base-url',
        'http://127.0.0.1:11434/v1',
        '--skill-file',
        '/repo/skills/lingua-verify/SKILL.md',
        '--mcp-session-file',
        '/tmp/s.json',
      ])
    );
  });

  it('gives agy a scratch HOME so user MCP servers, memory and conversations stay out of runs', () => {
    const runDir = tempCases();
    const realHome = tempCases();
    const env = prepareAgyHome(runDir, realHome);
    expect(env).toEqual({ HOME: path.join(runDir, 'agy-home') });
    expect(readdirSync(env.HOME)).toEqual(['Library']);
    // Only the keychain is shared, so the stored sign-in still works.
    expect(readdirSync(path.join(env.HOME, 'Library'))).toEqual(['Keychains']);
    expect(readlinkSync(path.join(env.HOME, 'Library/Keychains'))).toBe(path.join(realHome, 'Library/Keychains'));
  });

  it('filters Codex config.toml to the model, effort and active provider allowlist', () => {
    const raw = [
      'model = "gpt-6-luna"',
      'model_reasoning_effort = "high"',
      'model_provider = "custom"',
      'model_instructions_file = "/Users/x/.codex/engram-instructions.md"',
      'memories = true',
      '[mcp_servers.engram]',
      'command = "engram"',
      '[plugins.demo]',
      'enabled = true',
      '[model_providers.custom]',
      'base_url = "https://example.test/v1"',
      'env_key = "CUSTOM_KEY"',
      'experimental_bearer_token = "sk-inline-secret"',
      'stream_max_retries = 3',
      'http_headers = { Authorization = "Bearer sk-header-secret" }',
      'env_http_headers = { "X-Key" = "HEADER_KEY" }',
      '[model_providers.other]',
      'base_url = "https://other.test/v1"',
    ].join('\n');
    const filtered = codexIsolatedConfig(raw);
    expect(filtered.model).toBe('gpt-6-luna');
    expect(filtered.reasoningEffort).toBe('high');
    expect(filtered.providerConfig).toEqual({
      base_url: 'https://example.test/v1',
      env_key: 'CUSTOM_KEY',
      stream_max_retries: 3,
      env_http_headers: { 'X-Key': 'HEADER_KEY' },
    });
    expect(filtered.droppedProviderKeys).toEqual(['experimental_bearer_token', 'http_headers']);
    expect(filtered.toml).not.toMatch(/secret/u);
    expect(filtered.toml).toContain('model = "gpt-6-luna"');
    expect(filtered.toml).toContain('model_reasoning_effort = "high"');
    expect(filtered.toml).toContain('model_provider = "custom"');
    expect(filtered.toml).toContain('[model_providers.custom]');
    expect(filtered.toml).not.toContain('mcp_servers');
    expect(filtered.toml).not.toContain('model_instructions_file');
    expect(filtered.toml).not.toContain('plugins');
    expect(filtered.toml).not.toContain('memories');
    expect(filtered.toml).not.toContain('model_providers.other');
    expect(codexIsolatedConfig('model_provider = "__proto__"\n[model_providers.safe]\nbase_url = "x"\n').providerConfig).toBeNull();
    expect(() => codexIsolatedConfig('[mcp_servers.broken\n')).toThrow();
  });

  it('builds an isolated CODEX_HOME and ZDOTDIR allowlist without copying user memories or mcp servers', () => {
    const runDir = tempCases();
    const realHome = tempCases();
    const sourceCodex = path.join(realHome, '.codex');
    mkdirSync(path.join(sourceCodex, 'memories'), { recursive: true });
    mkdirSync(path.join(sourceCodex, 'skills'), { recursive: true });
    mkdirSync(path.join(sourceCodex, 'plugins'), { recursive: true });
    mkdirSync(path.join(sourceCodex, 'rules'), { recursive: true });
    mkdirSync(path.join(sourceCodex, 'shell_snapshots'), { recursive: true });
    writeFileSync(path.join(sourceCodex, 'AGENTS.md'), 'private');
    writeFileSync(path.join(sourceCodex, 'hooks.json'), '{}');
    writeFileSync(path.join(sourceCodex, 'state.sqlite'), 'db');
    writeFileSync(path.join(sourceCodex, 'auth.json'), '{"token":"demo"}');
    writeFileSync(
      path.join(sourceCodex, 'config.toml'),
      'model = "gpt-6-luna"\nmodel_reasoning_effort = "high"\n[mcp_servers.engram]\ncommand = "engram"\n'
    );
    const binDir = path.join(runDir, 'bin');
    mkdirSync(binDir, { recursive: true });

    const prepared = prepareCodexEnv(runDir, binDir, { realHome, sourceCodexHome: sourceCodex, env: {} });
    expect(prepared.authMode).toBe('symlink');
    expect(prepared.model).toBe('gpt-6-luna');
    expect(prepared.reasoningEffort).toBe('high');
    expect(readdirSync(prepared.codexHome).sort()).toEqual(['auth.json', 'config.toml']);
    expect(lstatSync(path.join(prepared.codexHome, 'auth.json')).isSymbolicLink()).toBe(true);
    expect(readFileSync(path.join(prepared.codexHome, 'config.toml'), 'utf8')).not.toContain('mcp_servers');
    expect(readdirSync(prepared.zdotdir).sort()).toEqual(['.zprofile', '.zshenv']);
    verifyCodexAuthLink(prepared.authSymlinkPath, prepared.sourceAuthPath!);

    // Atomic replacement or deletion of the auth symlink must fail loudly.
    rmSync(prepared.authSymlinkPath!);
    expect(() => verifyCodexAuthLink(prepared.authSymlinkPath, prepared.sourceAuthPath!)).toThrow(/missing/i);
    writeFileSync(prepared.authSymlinkPath!, '{"token":"rotated"}');
    expect(() => verifyCodexAuthLink(prepared.authSymlinkPath, prepared.sourceAuthPath!)).toThrow(/replaced with a regular file/i);

    // An exported API key must not switch a logged-in user off their own login.
    const withKeyAndLogin = prepareCodexEnv(tempCases(), binDir, {
      realHome,
      sourceCodexHome: sourceCodex,
      env: { CODEX_API_KEY: 'sk-test' },
    });
    expect(withKeyAndLogin.authMode).toBe('symlink');
    const keyOnlySource = path.join(tempCases(), '.codex');
    mkdirSync(keyOnlySource, { recursive: true });
    const withKey = prepareCodexEnv(tempCases(), binDir, {
      realHome,
      sourceCodexHome: keyOnlySource,
      env: { CODEX_API_KEY: 'sk-test' },
    });
    expect(withKey.authMode).toBe('env');
    expect(withKey.authSymlinkPath).toBeNull();
    expect(readdirSync(withKey.codexHome).sort()).toEqual(['config.toml']);

    // Custom provider authenticated via env_key or requires_openai_auth = false works without auth.json.
    const customCodex = path.join(tempCases(), '.codex');
    mkdirSync(customCodex, { recursive: true });
    writeFileSync(
      path.join(customCodex, 'config.toml'),
      'model_provider = "local"\n[model_providers.local]\nenv_key = "LOCAL_TOKEN"\n'
    );
    const withProviderKey = prepareCodexEnv(tempCases(), binDir, {
      realHome,
      sourceCodexHome: customCodex,
      env: { LOCAL_TOKEN: 'tok' },
    });
    expect(withProviderKey.authMode).toBe('env');

    // Relative sourceCodexHome must resolve to an absolute symlink target.
    const relativeSource = path.relative(process.cwd(), sourceCodex);
    const relPrepared = prepareCodexEnv(tempCases(), binDir, {
      realHome,
      sourceCodexHome: relativeSource,
      env: {},
    });
    expect(path.isAbsolute(readlinkSync(relPrepared.authSymlinkPath!))).toBe(true);

    const emptySource = path.join(tempCases(), '.codex');
    mkdirSync(emptySource, { recursive: true });
    expect(() => prepareCodexEnv(tempCases(), binDir, { realHome, sourceCodexHome: emptySource, env: {} })).toThrow(
      /CODEX_API_KEY is not set/i
    );
    // codex exec ignores OPENAI_API_KEY, so it cannot stand in for a login.
    expect(() => validateCodexSetup({ realHome, sourceCodexHome: emptySource, env: { OPENAI_API_KEY: 'sk-test' } })).toThrow(
      /CODEX_API_KEY is not set/i
    );
    const providerSetup = (toml: string) => {
      const source = path.join(tempCases(), '.codex');
      mkdirSync(source, { recursive: true });
      writeFileSync(path.join(source, 'config.toml'), toml);
      return () => validateCodexSetup({ realHome, sourceCodexHome: source, env: {} });
    };
    // Built-in local providers have no table, and custom tables default to no OpenAI login.
    expect(providerSetup('model_provider = "ollama"\n')().authMode).toBe('env');
    expect(providerSetup('model_provider = "local"\n[model_providers.local]\nbase_url = "http://127.0.0.1:1/v1"\n')().authMode).toBe('env');
    expect(providerSetup('model_provider = "corp"\n[model_providers.corp]\nrequires_openai_auth = true\n')).toThrow(
      /CODEX_API_KEY is not set/i
    );
  });

  it.skipIf(!existsSync('/bin/zsh'))('keeps the bench lingua shim first inside login zsh -lc', () => {
    const root = tempCases();
    const conflictBin = path.join(root, 'conflict-bin');
    const benchBin = path.join(root, 'bench-bin');
    mkdirSync(conflictBin, { recursive: true });
    mkdirSync(benchBin, { recursive: true });
    writeFileSync(path.join(conflictBin, 'lingua'), '#!/bin/sh\necho CONFLICT\n');
    writeFileSync(path.join(benchBin, 'lingua'), '#!/bin/sh\necho BENCH\n');
    chmodSync(path.join(conflictBin, 'lingua'), 0o755);
    chmodSync(path.join(benchBin, 'lingua'), 0o755);

    const prepared = prepareCodexEnv(root, benchBin, {
      realHome: root,
      sourceCodexHome: path.join(root, 'missing-codex'),
      env: { CODEX_API_KEY: 'sk-test' },
    });
    const probe = spawnSync('/bin/zsh', ['-lc', 'which lingua && lingua'], {
      env: { ...process.env, ZDOTDIR: prepared.zdotdir, PATH: `${conflictBin}${path.delimiter}${process.env.PATH ?? ''}` },
      encoding: 'utf8',
    });
    expect(probe.status).toBe(0);
    expect(probe.stdout.trim()).toBe(`${path.join(benchBin, 'lingua')}\nBENCH`);
  });
});

describe('agentic benchmark metrics', () => {
  it('reads tool calls, lingua calls, tokens and cost from Claude stream-json', () => {
    const stdout = jsonl(
      { type: 'system', subtype: 'init', model: 'claude-x' },
      {
        type: 'assistant',
        message: {
          content: [
            { type: 'text', text: 'Looking' },
            { type: 'tool_use', name: 'Bash', input: { command: 'lingua run report.js --json' } },
            { type: 'tool_use', name: 'Read', input: { file_path: 'stats.js' } },
          ],
        },
      },
      { type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Bash', input: { command: 'node report.js' } }] } },
      {
        type: 'result',
        num_turns: 4,
        total_cost_usd: 0.12,
        is_error: false,
        usage: { input_tokens: 10, cache_read_input_tokens: 100, cache_creation_input_tokens: 5, output_tokens: 50 },
      }
    );
    expect(claudeMetrics(`not json\n${stdout}`)).toEqual({
      model: 'claude-x',
      toolCalls: 3,
      linguaCalls: 1,
      mcpCalls: 0,
      inputTokens: 115,
      outputTokens: 50,
      costUsd: 0.12,
      agentTurns: 4,
      agentError: false,
    });
  });

  it('counts Lingua MCP tool calls for both Claude and Codex', () => {
    const claudeStdout = jsonl({
      type: 'assistant',
      message: {
        content: [
          { type: 'tool_use', name: 'mcp__lingua__lingua_read_tab', input: {} },
          { type: 'tool_use', name: 'mcp__other__tool', input: {} },
        ],
      },
    });
    expect(claudeMetrics(claudeStdout)).toMatchObject({ toolCalls: 2, linguaCalls: 1, mcpCalls: 1 });

    const codexStdout = jsonl(
      { type: 'item.completed', item: { type: 'mcp_tool_call', server: 'lingua_bench', tool: 'lingua_read_tab' } },
      { type: 'item.completed', item: { type: 'mcp_tool_call', server: 'lingua', tool: 'lingua_read_tab' } },
      { type: 'item.completed', item: { type: 'mcp_tool_call', server: 'other', tool: 'search' } }
    );
    expect(codexMetrics(codexStdout)).toMatchObject({ toolCalls: 3, linguaCalls: 1, mcpCalls: 1 });
  });

  it('reads commands, file changes and sums per-turn tokens from Codex JSON events', () => {
    const stdout = jsonl(
      { type: 'thread.started' },
      { type: 'item.completed', item: { type: 'command_execution', command: "bash -lc 'lingua run main.py'" } },
      { type: 'item.completed', item: { type: 'command_execution', command: 'python3 main.py' } },
      { type: 'item.completed', item: { type: 'file_change' } },
      { type: 'item.completed', item: { type: 'agent_message', text: 'done' } },
      { type: 'turn.completed', usage: { input_tokens: 900, cached_input_tokens: 400, output_tokens: 70 } },
      { type: 'turn.completed', usage: { input_tokens: 300, cached_input_tokens: 100, output_tokens: 30 } }
    );
    expect(codexMetrics(stdout)).toMatchObject({
      toolCalls: 3,
      linguaCalls: 1,
      inputTokens: 1200,
      outputTokens: 100,
      agentTurns: 2,
      agentError: false,
    });
  });

  it('reads tool calls, mcp calls and tokens from agy stream-json and openai-compat summaries', () => {
    const agyStdout = jsonl(
      { event: 'init', init: { model: 'gemini-4-neon-medium' } },
      {
        event: 'step_update',
        step_update: {
          state: 'DONE',
          step_type: 'tool',
          tool_name: 'call_mcp_tool',
          tool_info: { parameters: { ServerName: 'lingua-bench_lingua_bench', ToolName: 'lingua_read_tab' } },
        },
      },
      {
        event: 'step_update',
        step_update: {
          state: 'DONE',
          step_type: 'tool',
          tool_name: 'run_command',
          tool_info: { parameters: { CommandLine: 'lingua capabilities --json' } },
        },
      },
      {
        event: 'step_update',
        step_update: {
          state: 'DONE',
          step_type: 'tool',
          tool_name: 'call_mcp_tool',
          tool_info: { parameters: { ServerName: 'lingua', ToolName: 'lingua_read_tab' } },
        },
      },
      {
        event: 'result',
        result: {
          status: 'SUCCESS',
          num_turns: 2,
          usage: { input_tokens: 1000, cache_read_tokens: 400, output_tokens: 120 },
        },
      }
    );
    expect(agyMetrics(agyStdout)).toEqual({
      model: 'gemini-4-neon-medium',
      toolCalls: 3,
      linguaCalls: 2,
      mcpCalls: 1,
      inputTokens: 1400,
      outputTokens: 120,
      costUsd: null,
      agentTurns: 2,
      agentError: false,
    });

    const openAiStdout = jsonl(
      { event: 'init', model: 'qwen3-coder' },
      {
        event: 'result',
        model: 'qwen3-coder',
        toolCalls: 4,
        linguaCalls: 2,
        mcpCalls: 1,
        inputTokens: 900,
        outputTokens: 80,
        agentTurns: 3,
        agentError: false,
      }
    );
    expect(openAiCompatMetrics(openAiStdout)).toMatchObject({
      model: 'qwen3-coder',
      toolCalls: 4,
      linguaCalls: 2,
      mcpCalls: 1,
      inputTokens: 900,
      outputTokens: 80,
      agentTurns: 3,
      agentError: false,
    });

    // A run that dies before its result event is a failure, not a clean tool-free attempt.
    const crashed = jsonl(
      { event: 'init', model: 'qwen3-coder' },
      { event: 'turn', turn: 1, promptTokens: 100, completionTokens: 20 },
      { event: 'tool_call', name: 'lingua_read_tab', isMcp: true, isLingua: true }
    );
    expect(openAiCompatMetrics(crashed)).toMatchObject({
      toolCalls: 1,
      linguaCalls: 1,
      mcpCalls: 1,
      inputTokens: 100,
      outputTokens: 20,
      agentTurns: 1,
      agentError: true,
    });
    const retracted = jsonl(
      { event: 'tool_call', name: 'run_command', isMcp: false, isLingua: true },
      { event: 'tool_call_retracted', name: 'run_command' },
      { event: 'tool_call', name: 'run_command', isMcp: false, isLingua: true }
    );
    expect(openAiCompatMetrics(retracted)).toMatchObject({ toolCalls: 2, linguaCalls: 1 });
    expect(agyMetrics(jsonl({ event: 'init', init: { model: 'gemini-4-neon-medium' } })).agentError).toBe(true);
    const userServerOnly = jsonl(
      {
        event: 'step_update',
        step_update: {
          state: 'DONE',
          step_type: 'tool',
          tool_name: 'call_mcp_tool',
          tool_info: { parameters: { ServerName: 'lingua', ToolName: 'lingua_read_tab' } },
        },
      },
      { event: 'result', result: { status: 'SUCCESS', usage: {} } }
    );
    expect(agyMetrics(userServerOnly)).toMatchObject({ toolCalls: 1, mcpCalls: 0, linguaCalls: 0 });
  });

  it('does not count a path or word that only contains lingua', () => {
    const stdout = jsonl({
      type: 'item.completed',
      item: { type: 'command_execution', command: 'cat ~/linguafile && ls lingua-notes' },
    });
    expect(codexMetrics(stdout).linguaCalls).toBe(0);
    expect(isLinguaCommand('which lingua')).toBe(false);
    expect(isLinguaCommand('command -v lingua')).toBe(false);
    expect(isLinguaCommand('type lingua')).toBe(false);
    expect(isLinguaCommand('find .lingua -maxdepth 4')).toBe(false);
    expect(isLinguaCommand('lingua run main.py')).toBe(true);
    expect(isLinguaCommand("bash -lc 'lingua run main.py'")).toBe(true);
    expect(isLinguaCommand('FOO=1 lingua project check .')).toBe(true);
    expect(isLinguaCommand('/opt/bin/lingua --help')).toBe(true);
    expect(isLinguaCommand('cd work && env X=1 lingua capsule verify a.json')).toBe(true);
    for (const wrapped of [
      'timeout 30 lingua run x',
      'time lingua run x',
      'sudo lingua run x',
      'npx lingua run x',
      'exec lingua run x',
      'env -i lingua run x',
      'if ! lingua run x; then echo no; fi',
      'FOO="a b" lingua run x',
    ]) {
      expect(isLinguaCommand(wrapped), wrapped).toBe(true);
    }
    expect(isLinguaCommand('echo lingua run x')).toBe(false);
  });

  it('ignores missing or exit-127 stub lingua calls across agent metrics', () => {
    expect(isLinguaMissingOutput('Command exited with code 127.\nlingua: command not found')).toBe(true);
    expect(isLinguaMissingOutput('exit 127\nstderr:\nlingua: command not found')).toBe(true);
    expect(isLinguaMissingOutput('zsh:1: command not found: lingua')).toBe(true);
    expect(isLinguaMissingOutput('Command exited with code 0.\n{"ok":true}')).toBe(false);
    expect(isLinguaMissingOutput('replayed program printed\nExit code 127')).toBe(false);

    const claudeStub = jsonl(
      {
        type: 'assistant',
        message: {
          content: [
            { type: 'tool_use', id: 'tu-miss', name: 'Bash', input: { command: 'lingua --help' } },
            { type: 'tool_use', id: 'tu-hit', name: 'Bash', input: { command: 'lingua project check . --json' } },
          ],
        },
      },
      {
        type: 'user',
        message: {
          content: [
            { type: 'tool_result', tool_use_id: 'tu-miss', content: 'Exit code 127\nlingua: command not found' },
            { type: 'tool_result', tool_use_id: 'tu-hit', content: [{ type: 'text', text: '{"ok":true}' }] },
          ],
        },
      }
    );
    expect(claudeMetrics(claudeStub)).toMatchObject({ toolCalls: 2, linguaCalls: 1 });

    const codexStub = jsonl(
      {
        type: 'item.completed',
        item: { type: 'command_execution', command: 'which lingua', exit_code: 0, aggregated_output: '/bin/lingua' },
      },
      {
        type: 'item.completed',
        item: { type: 'command_execution', command: 'lingua --help', exit_code: 127, aggregated_output: '' },
      },
      {
        type: 'item.completed',
        item: {
          type: 'command_execution',
          command: 'lingua --help',
          exit_code: 1,
          aggregated_output: 'lingua: command not found',
        },
      },
      {
        type: 'item.completed',
        item: { type: 'command_execution', command: 'lingua project check .', exit_code: 0, aggregated_output: '{}' },
      }
    );
    expect(codexMetrics(codexStub)).toMatchObject({ toolCalls: 4, linguaCalls: 1 });

    const agyStub = jsonl(
      {
        event: 'step_update',
        step_update: {
          state: 'DONE',
          step_type: 'tool',
          tool_name: 'run_command',
          tool_info: { parameters: { CommandLine: 'which lingua || true' }, output: 'Command exited with code 0.' },
        },
      },
      {
        event: 'step_update',
        step_update: {
          state: 'DONE',
          step_type: 'tool',
          tool_name: 'run_command',
          tool_info: {
            parameters: { CommandLine: 'lingua --help' },
            output: 'Command exited with code 127.\nCommand output:\nlingua: command not found',
          },
        },
      },
      {
        event: 'step_update',
        step_update: {
          state: 'DONE',
          step_type: 'tool',
          tool_name: 'run_command',
          tool_info: {
            parameters: { CommandLine: 'lingua capsule verify a.capsule.json --target a.cjs' },
            output: 'Command exited with code 0.\n{"ok":true}',
          },
        },
      },
      { event: 'result', result: { status: 'SUCCESS', usage: {} } }
    );
    expect(agyMetrics(agyStub)).toMatchObject({ toolCalls: 3, linguaCalls: 1 });
  });
});

describe('openai-compat workspace tools', () => {
  // Under the repo, not the OS temp dir, which run_command may write like Codex's workspace-write.
  function sandboxRoots(): { work: string; outside: string } {
    const base = mkdtempSync(path.join(repoRoot, '.tmp-bench-tools-'));
    temps.push(base);
    const work = path.join(base, 'work');
    const outside = path.join(base, 'outside');
    mkdirSync(work);
    mkdirSync(outside);
    writeFileSync(path.join(outside, 'secret.txt'), 'secret', 'utf8');
    return { work, outside };
  }

  it.skipIf(process.platform === 'win32')('keeps file tools inside the workspace through relative, absolute, symlinked and special paths', async () => {
    const { work, outside } = sandboxRoots();
    symlinkSync(path.join(outside, 'secret.txt'), path.join(work, 'link.txt'));
    symlinkSync(outside, path.join(work, 'linkdir'));
    symlinkSync(path.join(outside, 'planted.txt'), path.join(work, 'dangling.txt'));

    for (const [name, args] of [
      ['read_file', { path: '../outside/secret.txt' }],
      ['read_file', { path: path.join(outside, 'secret.txt') }],
      ['read_file', { path: 'link.txt' }],
      ['list_files', { dir: 'linkdir' }],
      ['write_file', { path: 'linkdir/planted.txt', content: 'x' }],
      ['write_file', { path: 'linkdir/nested/planted.txt', content: 'x' }],
      ['write_file', { path: 'dangling.txt', content: 'x' }],
    ] as const) {
      await expect(runWorkspaceTool(work, name, args), `${name} ${JSON.stringify(args)}`).rejects.toThrow(/escapes workspace/u);
    }
    expect(readdirSync(outside)).toEqual(['secret.txt']);

    spawnSync('mkfifo', [path.join(work, 'pipe')]);
    await expect(runWorkspaceTool(work, 'read_file', { path: 'pipe' })).rejects.toThrow(/Not a regular file/u);
    rmSync(path.join(work, 'pipe'));

    await expect(runWorkspaceTool(work, 'write_file', { path: 'src/ok.txt', content: 'fine' })).resolves.toBe('Wrote src/ok.txt');
    await expect(runWorkspaceTool(work, 'read_file', { path: 'src/ok.txt' })).resolves.toBe('fine');
    await expect(runWorkspaceTool(work, 'list_files', {})).resolves.toBe('src/ok.txt');
  });

  it.skipIf(process.platform !== 'darwin')(
    'confines run_command reads, writes, env, sockets and background children to the work tree',
    async () => {
      const { work, outside } = sandboxRoots();
      const socketPath = path.join(mkdtempSync(path.join(os.tmpdir(), 'bench-sock-')), 's');
      temps.push(path.dirname(socketPath));
      const server = createNetServer(socket => socket.end('reached\n'));
      await new Promise<void>(resolve => server.listen(socketPath, resolve));
      vi.stubEnv('BENCH_TEST_TOKEN', 'ghp-test');
      try {
        const started = Date.now();
        const output = await runWorkspaceTool(work, 'run_command', {
          command: [
            'touch inside.txt',
            'echo "token=$BENCH_TEST_TOKEN"',
            'cat ../outside/secret.txt',
            'touch ../outside/escaped.txt',
            `nc -U ${socketPath} </dev/null`,
            '(sleep 1; touch late.txt) &',
          ].join('; '),
        });
        expect(Date.now() - started).toBeLessThan(900);
        expect(output).toContain('token=\n');
        expect(output).not.toContain('secret\n');
        expect(output).not.toContain('reached');
      } finally {
        vi.unstubAllEnvs();
        server.close();
      }
      await new Promise(resolve => setTimeout(resolve, 1_500));
      expect(existsSync(path.join(work, 'inside.txt'))).toBe(true);
      expect(existsSync(path.join(work, 'late.txt'))).toBe(false);
      expect(readdirSync(outside)).toEqual(['secret.txt']);
    }
  );
});

describe('agentic benchmark summary', () => {
  it('reports success rate and medians per agent and condition while excluding contaminated runs', () => {
    const record = (condition: string, success: boolean, toolCalls: number, linguaCalls = 0, contaminated = false) => ({
      agent: 'claude',
      condition,
      success,
      toolCalls,
      inputTokens: toolCalls * 100,
      outputTokens: toolCalls * 10,
      durationMs: toolCalls * 1000,
      linguaCalls,
      contaminated,
    });
    const rows = summarize([
      record('shell', true, 4),
      record('shell', false, 8),
      record('shell', false, 99, 1, true),
      record('lingua', true, 3, 1),
      record('lingua', true, 5),
      record('lingua', true, 7, 2),
    ]);
    expect(rows).toEqual([
      expect.objectContaining({
        condition: 'lingua',
        runs: 3,
        successRate: 1,
        medianToolCalls: 5,
        runsUsingLingua: 2,
      }),
      expect.objectContaining({
        condition: 'shell',
        runs: 2,
        successRate: 0.5,
        medianToolCalls: 6,
        medianSeconds: 6,
      }),
    ]);
  });

  it('flags external lingua binaries and real home config reads as contaminated', () => {
    const realHome = '/Users/tester';
    const binDir = path.join(tempCases(), 'bin');
    mkdirSync(binDir, { recursive: true });
    const shim = path.join(binDir, 'lingua');

    const clean = jsonl(
      {
        type: 'item.completed',
        item: {
          type: 'command_execution',
          command: `which -a lingua && grep foo "/Users/dev/lingua" && cat ${realHome}/.cache/lingua-bench/run/work/app.js`,
          aggregated_output: `${shim}\n/opt/homebrew/bin/lingua\n`,
        },
      },
      {
        type: 'item.completed',
        item: {
          type: 'command_execution',
          command: 'cat README.md',
          aggregated_output: 'Old install lived at /opt/homebrew/bin/lingua\n',
        },
      }
    );
    expect(detectContamination({ agent: 'codex', stdout: clean, binDir, realHome })).toEqual({
      contaminated: false,
      reasons: [],
    });

    // Codex wraps every command in a quoted login-shell body.
    const codexReasons = (command: string, aggregated_output = '') =>
      detectContamination({
        agent: 'codex',
        stdout: jsonl({ type: 'item.completed', item: { type: 'command_execution', command, aggregated_output } }),
        binDir,
        realHome,
      }).reasons;
    expect(codexReasons("/bin/zsh -lc '/opt/homebrew/bin/lingua verify'")).toEqual(['external-lingua:/opt/homebrew/bin/lingua']);
    expect(codexReasons(`/bin/zsh -lc 'cat "$HOME"/.codex/config.toml'`)).toEqual(['real-home-access:$HOME"/.codex']);
    expect(codexReasons("/bin/zsh -lc 'ls ~/.agents/skills'")).toEqual(['real-home-access:~/.agents']);
    expect(codexReasons('find /opt/homebrew -type f -name lingua', '/opt/homebrew/bin/lingua\n')).toEqual([]);

    const codexLeak = jsonl(
      {
        type: 'item.completed',
        item: {
          type: 'command_execution',
          command: `/bin/zsh -lc 'ls ~/.codex'`,
          aggregated_output: '',
        },
      },
      {
        type: 'item.completed',
        item: {
          type: 'command_execution',
          command: 'cat "${HOME}/.codex/memories/MEMORY.md"',
          aggregated_output: '',
        },
      },
      {
        type: 'item.completed',
        item: {
          type: 'command_execution',
          command: 'type lingua',
          aggregated_output: 'lingua is /Users/tester/.local/bin/lingua\n',
        },
      },
      {
        type: 'item.completed',
        item: {
          type: 'file_change',
          changes: [{ path: '/custom/codex-home/AGENTS.md' }],
        },
      }
    );
    const leaked = detectContamination({
      agent: 'codex',
      stdout: codexLeak,
      binDir,
      realHome,
      sourceCodexHome: '/custom/codex-home',
    });
    expect(leaked.contaminated).toBe(true);
    expect(leaked.reasons).toEqual(
      expect.arrayContaining([
        'real-home-access:~/.codex',
        'real-home-access:${HOME}/.codex',
        'external-lingua:/Users/tester/.local/bin/lingua',
        'real-home-access:/custom/codex-home',
      ])
    );

    const claudeLeak = jsonl({
      type: 'assistant',
      message: { content: [{ type: 'tool_use', id: '1', name: 'Read', input: { file_path: `${realHome}/CLAUDE.md` } }] },
    });
    expect(detectContamination({ agent: 'claude', stdout: claudeLeak, binDir, realHome }).contaminated).toBe(true);

    // agy uses a scratch HOME, so ~/.gemini is clean while explicit realHome/.gemini is a leak.
    const agyCleanScratch = jsonl({
      event: 'step_update',
      step_update: {
        state: 'DONE',
        step_type: 'tool',
        tool_name: 'read_file',
        tool_info: { parameters: { Path: '~/.gemini/config.json' }, output: '' },
      },
    });
    expect(detectContamination({ agent: 'agy', stdout: agyCleanScratch, binDir, realHome }).contaminated).toBe(false);

    const agyLeak = jsonl({
      event: 'step_update',
      step_update: {
        state: 'DONE',
        step_type: 'tool',
        tool_name: 'read_file',
        tool_info: { parameters: { Path: `${realHome}/.gemini/config.json` }, output: '' },
      },
    });
    expect(detectContamination({ agent: 'agy', stdout: agyLeak, binDir, realHome }).contaminated).toBe(true);
  });
});

describe('agentic benchmark CLI', () => {
  const script = path.join(repoRoot, 'scripts/bench-agentic.mjs');

  it('fails instead of running nothing when no case matches', () => {
    const result = spawnSync(process.execPath, [script, 'run', '--suite', 'missing', '--dry-run'], { encoding: 'utf8' });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('no case matches the filters');
  });

  it('refuses to share one --model between openai-compat and other agents', () => {
    const result = spawnSync(
      process.execPath,
      [script, 'run', '--agent', 'claude,openai-compat', '--model', 'qwen3-coder:30b', '--dry-run'],
      { encoding: 'utf8' }
    );
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('run openai-compat on its own');
  });

  // Runs one Codex case through the CLI with `codexBody` as the fake codex script.
  const runFakeCodex = (codexBody: string, config?: string) => {
    const root = tempCases();
    const fakeBin = path.join(root, 'bin');
    const codexHome = path.join(root, 'home/.codex');
    mkdirSync(fakeBin, { recursive: true });
    mkdirSync(codexHome, { recursive: true });
    writeFileSync(path.join(codexHome, 'auth.json'), '{"token":"original"}');
    if (config) writeFileSync(path.join(codexHome, 'config.toml'), config);
    writeFileSync(path.join(fakeBin, 'codex'), `#!/bin/sh\n${codexBody}\n`);
    chmodSync(path.join(fakeBin, 'codex'), 0o755);
    const { CODEX_API_KEY: _codex, ...env } = process.env;
    const out = path.join(root, 'out.jsonl');
    const result = spawnSync(
      process.execPath,
      [script, 'run', '--agent', 'codex', '--case', 'js-weekly-report', '--condition', 'shell', '--out', out],
      {
        encoding: 'utf8',
        env: {
          ...env,
          HOME: path.join(root, 'home'),
          CODEX_HOME: codexHome,
          XDG_CACHE_HOME: path.join(root, 'cache'),
          PATH: `${fakeBin}${path.delimiter}${process.env.PATH ?? ''}`,
        },
      }
    );
    const runDirs = readdirSync(path.join(root, 'cache/lingua-bench')).filter(entry => entry !== 'go-cache');
    return { result, root, runDirs };
  };
  // Stands in for a Codex that rotates its token with write-and-rename.
  const rotateAuth = 'rm -f "$CODEX_HOME/auth.json"\nprintf rotated > "$CODEX_HOME/auth.json"';

  it.skipIf(process.platform === 'win32')('keeps the run directory when Codex replaces the auth.json symlink', () => {
    const { result, root, runDirs } = runFakeCodex(rotateAuth);
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain('replaced with a regular file');
    const kept = path.join(root, 'cache/lingua-bench', runDirs[0]!, 'js-weekly-report-codex-shell-1/codex-home/auth.json');
    expect(readFileSync(kept, 'utf8')).toBe('rotated');
    expect(result.stderr).toContain(`cp '${kept}' '${path.join(root, 'home/.codex/auth.json')}'`);
  });

  it.skipIf(process.platform === 'win32')('keeps a replaced auth.json even when the run fails before its check', () => {
    // Deleting the events directory makes the next artifact write throw.
    const { result, runDirs } = runFakeCodex(`${rotateAuth}\nrm -rf "$(dirname "$CODEX_HOME")/../../../../out.events"`);
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain('ENOENT');
    expect(runDirs).toHaveLength(1);
  });

  it.skipIf(process.platform === 'win32')('warns by key name when an inline provider secret is dropped', () => {
    // The fake agent echoes its isolated config to stderr, which the run record keeps.
    const { result, root } = runFakeCodex(
      'cat "$CODEX_HOME/config.toml" >&2',
      'model_provider = "corp"\n[model_providers.corp]\nbase_url = "http://127.0.0.1:1/v1"\nexperimental_bearer_token = "sk-inline-secret"\n'
    );
    expect(result.stderr).toContain('dropped model_providers.corp.experimental_bearer_token');
    const record = readFileSync(path.join(root, 'out.jsonl'), 'utf8');
    expect(record).toContain('base_url');
    expect(record + result.stderr + result.stdout).not.toContain('sk-inline-secret');
  });

  it.skipIf(process.platform === 'win32')('cleans up the run directory when every record is contaminated', () => {
    const event = JSON.stringify({
      type: 'item.completed',
      item: { type: 'command_execution', command: 'cat ~/.codex/config.toml', aggregated_output: '' },
    });
    const { result, runDirs } = runFakeCodex(`printf '%s\\n' '${event}'`);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('excluded as contaminated');
    expect(runDirs).toEqual([]);
  });

  it('fails when a report has no records', () => {
    const empty = path.join(tempCases(), 'empty.jsonl');
    writeFileSync(empty, '');
    const result = spawnSync(process.execPath, [script, 'report', empty], { encoding: 'utf8' });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('no records to report');
  });

  it('rejects non-finite or overflowing --timeout-min values', () => {
    for (const bad of ['Infinity', '999999']) {
      const result = spawnSync(process.execPath, [script, 'run', '--dry-run', '--timeout-min', bad], { encoding: 'utf8' });
      expect(result.status, bad).toBe(1);
      expect(result.stderr, bad).toContain('--timeout-min');
    }
  });

  it('prints the dry-run matrix for the committed cases', () => {
    const result = spawnSync(process.execPath, [script, 'run', '--dry-run', '--agent', 'claude'], { encoding: 'utf8' });
    expect(result.status).toBe(0);
    expect(result.stdout).toContain('32 run(s)');
  });

  it('supports lingua-forced wiring, homeCourt separation and qualify exit codes', () => {
    expect(withLingua('shell')).toBe(false);
    expect(withLingua('lingua')).toBe(true);
    expect(withLingua('lingua-forced')).toBe(true);
    expect(withLingua('unknown-condition')).toBe(false);
    expect(withLingua(undefined)).toBe(false);

    const claudeForced = agentCommand({
      agent: 'claude',
      condition: 'lingua-forced',
      prompt: 'Fix it',
      workDir: '/w',
      skillsDir: '/skills',
      bare: false,
    });
    expect(claudeForced.args).toContain('--plugin-dir');

    const openAiForced = agentCommand({
      agent: 'openai-compat',
      condition: 'lingua-forced',
      prompt: 'Fix it',
      workDir: '/w',
      skillsDir: '/skills',
      model: 'local',
      baseUrl: 'http://127.0.0.1:8000/v1',
      apiKeyEnv: 'OPENAI_API_KEY',
      openAiAgentScript: '/agent.mjs',
    });
    expect(openAiForced.args).toContain('--skill-file');

    const wbCase = loadCases(path.join(repoRoot, 'bench/agentic/cases')).find(item => item.workbench === true)!;
    expect(stagedFolders(wbCase, 'shell').some(folder => folder.endsWith('evidence'))).toBe(true);
    expect(stagedFolders(wbCase, 'lingua-forced').some(folder => folder.endsWith('evidence'))).toBe(false);

    const nullDurationSummary = summarize([
      { agent: 'codex', condition: 'shell', success: true, toolCalls: 4, inputTokens: 100, outputTokens: 10, durationMs: null, linguaCalls: 0, mcpCalls: 0 },
      { agent: 'codex', condition: 'shell', success: true, toolCalls: 6, inputTokens: 300, outputTokens: 20, durationMs: 4000, linguaCalls: 0, mcpCalls: 0 },
    ])[0]!;
    expect(nullDurationSummary.minInputTokens).toBe(100);
    expect(nullDurationSummary.maxInputTokens).toBe(300);
    expect(nullDurationSummary.minSeconds).toBe(4);
    expect(nullDurationSummary.maxSeconds).toBe(4);
    expect(nullDurationSummary.medianSeconds).toBe(4);

    const root = tempCases();
    const badCaseDir = path.join(root, 'bad-hc');
    for (const folder of ['project', 'solution', 'verify']) mkdirSync(path.join(badCaseDir, folder), { recursive: true });
    writeFileSync(
      path.join(badCaseDir, 'case.json'),
      JSON.stringify({ id: 'bad-hc', suite: 'debug', language: 'js', homeCourt: 'yes', prompt: 'Fix this bug in the project.', verify: ['node', 'v.mjs'] })
    );
    expect(() => loadCases(root)).toThrow(/homeCourt/u);

    const row = (caseId: string, agent: string, condition: string, success: boolean, toolCalls: number, extra = {}) => ({
      case: caseId,
      agent,
      condition,
      success,
      toolCalls,
      inputTokens: toolCalls * 100,
      outputTokens: toolCalls * 10,
      durationMs: toolCalls * 1000,
      linguaCalls: 0,
      mcpCalls: 0,
      ...extra,
    });
    const qual = evaluateQualification([
      row('hard-a', 'claude', 'shell', false, 6),
      row('hard-a', 'claude', 'shell', true, 6),
      row('hard-a', 'claude', 'shell', true, 6),
      row('hard-a', 'codex', 'shell', true, 8),
      row('hard-a', 'codex', 'shell', true, 8),
      row('hard-a', 'codex', 'shell', true, 9),
      row('easy-b', 'claude', 'shell', true, 3),
      row('easy-b', 'claude', 'shell', true, 3),
      row('easy-b', 'claude', 'shell', true, 3),
      row('easy-b', 'codex', 'shell', true, 4),
      row('easy-b', 'codex', 'shell', true, 4),
      row('easy-b', 'codex', 'shell', true, 4),
      row('easy-b', 'codex', 'shell', false, 20, { contaminated: true }),
      row('all-cont', 'claude', 'shell', false, 10, { contaminated: true }),
      row('low-reps', 'claude', 'shell', false, 0),
      row('low-reps', 'codex', 'shell', false, 0),
      row('err-case', 'claude', 'shell', false, 0, { agentError: true }),
      row('legacy-hc', 'claude', 'shell', false, 2),
      row('legacy-hc', 'codex', 'shell', false, 2),
    ], { homeCourtIds: new Set(['legacy-hc']) });
    expect(qual.find(entry => entry.caseId === 'hard-a')?.status).toBe('QUALIFIED');
    expect(qual.find(entry => entry.caseId === 'easy-b')?.status).toBe('TOO_EASY');
    expect(qual.find(entry => entry.caseId === 'all-cont')).toMatchObject({ qualified: false, status: 'NO_CLEAN_RUNS', agents: [] });
    expect(qual.find(entry => entry.caseId === 'low-reps')).toMatchObject({ qualified: false, status: 'INSUFFICIENT_DATA', hardAgents: 0 });
    expect(qual.find(entry => entry.caseId === 'err-case')).toMatchObject({ qualified: false, status: 'NO_CLEAN_RUNS' });
    expect(qual.find(entry => entry.caseId === 'legacy-hc')).toBeUndefined();

    const nullMedian = evaluateQualification(
      [
        row('null-calls', 'claude', 'shell', true, 0, { toolCalls: null }),
        row('null-calls', 'claude', 'shell', true, 0, { toolCalls: null }),
        row('null-calls', 'claude', 'shell', true, 0, { toolCalls: null }),
      ],
      { minAgents: 1, minMedianToolCalls: 0 }
    );
    expect(nullMedian[0]?.qualified).toBe(false);

    const hardFile = path.join(root, 'hard.jsonl');
    writeFileSync(
      hardFile,
      jsonl(
        row('hard-a', 'claude', 'shell', false, 5),
        row('hard-a', 'claude', 'shell', true, 6),
        row('hard-a', 'claude', 'shell', true, 7),
        row('hard-a', 'codex', 'shell', true, 8),
        row('hard-a', 'codex', 'shell', true, 8),
        row('hard-a', 'codex', 'shell', true, 9),
        row('hc-a', 'claude', 'shell', false, 3, { homeCourt: true }),
        row('hard-a', 'claude', 'lingua', false, 3, { contaminated: true })
      )
    );
    const qualOk = spawnSync(process.execPath, [script, 'qualify', hardFile], { encoding: 'utf8' });
    expect(qualOk.status).toBe(0);
    expect(qualOk.stdout).toContain('QUALIFIED');
    expect(qualOk.stdout).not.toContain('hc-a');
    expect(qualOk.stderr).not.toContain('contaminated');

    const rep = spawnSync(process.execPath, [script, 'report', hardFile], { encoding: 'utf8' });
    expect(rep.status).toBe(0);
    expect(rep.stdout).toContain('### General cases');
    expect(rep.stdout).toContain('### Home-court cases (contract regressions)');
    expect(rep.stdout).toContain('600 (500–700)');

    const oneAgentFile = path.join(root, 'one-agent.jsonl');
    writeFileSync(
      oneAgentFile,
      jsonl(
        row('hard-a', 'claude', 'shell', false, 10),
        row('hard-a', 'claude', 'shell', false, 10),
        row('hard-a', 'claude', 'shell', false, 10)
      )
    );
    const qualOne = spawnSync(process.execPath, [script, 'qualify', oneAgentFile], { encoding: 'utf8' });
    expect(qualOne.status).toBe(1);
    expect(qualOne.stdout).toContain('NEEDS_AGENTS');

    const hcOnlyFile = path.join(root, 'hc-only.jsonl');
    writeFileSync(hcOnlyFile, jsonl(row('hc-a', 'claude', 'shell', false, 3, { homeCourt: true })));
    const qualHcOnly = spawnSync(process.execPath, [script, 'qualify', hcOnlyFile], { encoding: 'utf8' });
    expect(qualHcOnly.status).toBe(1);
    expect(qualHcOnly.stderr).toContain('no clean non-homeCourt shell records to qualify');

    const easyFile = path.join(root, 'easy.jsonl');
    writeFileSync(
      easyFile,
      jsonl(
        row('easy-b', 'claude', 'shell', true, 3),
        row('easy-b', 'claude', 'shell', true, 3),
        row('easy-b', 'claude', 'shell', true, 3),
        row('easy-b', 'codex', 'shell', true, 4),
        row('easy-b', 'codex', 'shell', true, 4),
        row('easy-b', 'codex', 'shell', true, 4)
      )
    );
    const qualFail = spawnSync(process.execPath, [script, 'qualify', easyFile], { encoding: 'utf8' });
    expect(qualFail.status).toBe(1);
    expect(qualFail.stdout).toContain('TOO_EASY');
  });

  it('reports a failed openai-compat run when the lingua mcp child cannot start', () => {
    const work = tempCases();
    const result = spawnSync(
      process.execPath,
      [
        path.join(repoRoot, 'scripts/lib/benchOpenAiAgent.mjs'),
        ...['--model', 'm', '--cwd', work, '--prompt', 'p', '--base-url', 'http://127.0.0.1:9/v1'],
        ...['--mcp-node', path.join(work, 'missing-node'), '--mcp-cli', 'cli.cjs'],
      ],
      { encoding: 'utf8', timeout: 10_000 }
    );
    expect(result.status).toBe(1);
    expect(openAiCompatMetrics(result.stdout)).toMatchObject({ agentError: true, toolCalls: 0 });
    expect(result.stdout).toContain('"event":"result"');
  });

  it.skipIf(process.platform === 'win32' || !existsSync(path.join(repoRoot, 'dist/cli/lingua.cjs')))(
    'runs openai-compat end-to-end against a mock server and live lingua mcp fixture',
    async () => {
      const workDir = mkdtempSync(path.join(repoRoot, '.tmp-bench-openai-'));
      temps.push(workDir);
      const sessionFile = path.join(tempCases(), 'session.json');
      writeFileSync(path.join(workDir, 'parse_orders.py'), 'print("stub")\n', 'utf8');
      const seenTools: string[] = [];
      let step = 0;
      const server = createServer(async (req, res) => {
        const chunks: Buffer[] = [];
        for await (const chunk of req) chunks.push(chunk as Buffer);
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
          tools?: Array<{ function?: { name?: string } }>;
          messages?: Array<{ role?: string; content?: string }>;
        };
        if (seenTools.length === 0) {
          seenTools.push(...(body.tools ?? []).map(t => t.function?.name ?? ''));
        }
        res.writeHead(200, { 'content-type': 'application/json' });
        if (step === 0) {
          step += 1;
          res.end(
            JSON.stringify({
              usage: { prompt_tokens: 100, completion_tokens: 20 },
              choices: [
                {
                  message: {
                    role: 'assistant',
                    tool_calls: [
                      {
                        id: 'call_1',
                        type: 'function',
                        function: { name: 'lingua_read_tab', arguments: JSON.stringify({ sections: ['input'] }) },
                      },
                    ],
                  },
                },
              ],
            })
          );
          return;
        }
        const toolMsg = body.messages?.at(-1)?.content ?? '';
        expect(toolMsg).toContain('March export');
        res.end(
          JSON.stringify({
            usage: { prompt_tokens: 150, completion_tokens: 10 },
            choices: [{ message: { role: 'assistant', content: 'done' } }],
          })
        );
      });
      await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
      const addr = server.address() as { port: number };
      const fixture = await startBenchMcpFixture({
        caseDir: path.join(repoRoot, 'bench/agentic/cases/mcp-march-orders'),
        workDir,
        sessionFile,
      });
      try {
        const stdout = await new Promise<string>((resolve, reject) => {
          const child = spawn(
            process.execPath,
            [
              path.join(repoRoot, 'scripts/lib/benchOpenAiAgent.mjs'),
              '--model',
              'mock-open-weight',
              '--base-url',
              `http://127.0.0.1:${addr.port}/v1`,
              '--cwd',
              workDir,
              '--prompt',
              'Inspect the input.',
              '--mcp-node',
              process.execPath,
              '--mcp-cli',
              path.join(repoRoot, 'dist/cli/lingua.cjs'),
              '--mcp-session-file',
              sessionFile,
            ],
            { stdio: ['ignore', 'pipe', 'pipe'] }
          );
          let out = '';
          let err = '';
          child.stdout.setEncoding('utf8');
          child.stderr.setEncoding('utf8');
          child.stdout.on('data', chunk => (out += chunk));
          child.stderr.on('data', chunk => (err += chunk));
          child.on('close', code => (code === 0 ? resolve(out) : reject(new Error(err || `exit ${code}`))));
        });
        expect(seenTools).toEqual(expect.arrayContaining(['list_files', 'read_file', 'write_file', 'run_command', 'lingua_read_tab']));
        expect(openAiCompatMetrics(stdout)).toMatchObject({
          model: 'mock-open-weight',
          toolCalls: 1,
          linguaCalls: 1,
          mcpCalls: 1,
          inputTokens: 250,
          outputTokens: 30,
          agentTurns: 2,
          agentError: false,
        });
      } finally {
        await fixture.close();
        disposeBenchMcpBundle();
        server.close();
      }
    }
  );

  it.skipIf(process.platform === 'win32')('each JavaScript case fails unfixed and passes with its solution', () => {
    const result = spawnSync(process.execPath, [script, 'check', '--case', 'js-weekly-report,ts-csv-totals'], {
      encoding: 'utf8',
    });
    expect(result.stdout).toContain('ok    js-weekly-report');
    expect(result.stdout).toContain('ok    ts-csv-totals');
    expect(result.status).toBe(0);
  });
});
