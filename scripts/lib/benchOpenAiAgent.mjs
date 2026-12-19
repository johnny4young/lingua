#!/usr/bin/env node
// Minimal OpenAI-compatible (Ollama, vLLM, LM Studio, etc.) agent runner for
// bench:agentic. Exposes workspace-scoped file/command tools plus any tools
// discovered from a `lingua mcp` stdio bridge, emitting JSONL metrics on stdout.

import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { parseArgs } from 'node:util';

const MAX_TURNS = 20;
const MAX_OUTPUT_CHARS = 12_000;
const CMD_TIMEOUT_MS = 60_000;
const LINGUA_CALL = /(^|[\s;&|(`'"])lingua(\s|$)/u;

function emit(event) {
  process.stdout.write(`${JSON.stringify(event)}\n`);
}

function truncate(text) {
  const value = String(text ?? '');
  return value.length > MAX_OUTPUT_CHARS ? `${value.slice(0, MAX_OUTPUT_CHARS)}\n…[truncated]` : value;
}

function resolveInside(workDir, relPath) {
  const root = path.resolve(workDir);
  const target = path.resolve(root, relPath || '.');
  if (target !== root && !target.startsWith(`${root}${path.sep}`)) {
    throw new Error(`Path escapes workspace: ${relPath}`);
  }
  return target;
}

function listWorkspaceFiles(workDir, relDir = '.') {
  const root = resolveInside(workDir, relDir);
  const out = [];
  const walk = current => {
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      if (entry.name === '.git' || entry.name === '.agents' || entry.name === 'node_modules') continue;
      const full = path.join(current, entry.name);
      const rel = path.relative(workDir, full);
      if (entry.isDirectory()) walk(full);
      else if (entry.isFile()) out.push(rel);
      if (out.length >= 200) return;
    }
  };
  if (existsSync(root)) walk(root);
  return out.sort();
}

function startMcpStdioClient({ nodePath, cliBundle, sessionFile }) {
  const args = [cliBundle, 'mcp', ...(sessionFile ? ['--session-file', sessionFile] : [])];
  const child = spawn(nodePath, args, { stdio: ['pipe', 'pipe', 'pipe'] });
  const pending = new Map();
  let nextId = 1;
  const rl = createInterface({ input: child.stdout, crlfDelay: Infinity });
  rl.on('line', line => {
    const trimmed = line.trim();
    if (!trimmed.startsWith('{')) return;
    let msg;
    try {
      msg = JSON.parse(trimmed);
    } catch {
      return;
    }
    if (msg.id !== undefined && pending.has(msg.id)) {
      const { resolve, reject } = pending.get(msg.id);
      pending.delete(msg.id);
      if (msg.error) reject(new Error(msg.error.message || 'MCP error'));
      else resolve(msg.result);
    }
  });
  const request = (method, params = {}) =>
    new Promise((resolve, reject) => {
      const id = nextId++;
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`MCP timeout for ${method}`));
      }, 30_000);
      timer.unref?.();
      pending.set(id, {
        resolve: val => {
          clearTimeout(timer);
          resolve(val);
        },
        reject: err => {
          clearTimeout(timer);
          reject(err);
        },
      });
      child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
    });
  const notify = (method, params = {}) => {
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method, params })}\n`);
  };
  const close = () => {
    rl.close();
    child.stdin.end();
    child.kill('SIGTERM');
  };
  return {
    init: async () => {
      await request('initialize', {
        protocolVersion: '2025-03-26',
        capabilities: {},
        clientInfo: { name: 'lingua-bench-openai-compat', version: '1.0.0' },
      });
      notify('notifications/initialized');
      const listed = await request('tools/list', {});
      return Array.isArray(listed?.tools) ? listed.tools : [];
    },
    callTool: async (name, arguments_) => {
      const result = await request('tools/call', { name, arguments: arguments_ ?? {} });
      const texts = Array.isArray(result?.content)
        ? result.content.filter(item => item?.type === 'text').map(item => item.text)
        : [];
      return texts.join('\n') || JSON.stringify(result);
    },
    close,
  };
}

function baseTools() {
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

function runWorkspaceTool(workDir, name, args) {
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
  if (name === 'run_command') {
    const result = spawnSync('sh', ['-c', String(args.command ?? '')], {
      cwd: workDir,
      encoding: 'utf8',
      timeout: CMD_TIMEOUT_MS,
      env: process.env,
    });
    const parts = [`exit ${result.status ?? -1}`];
    if (result.stdout) parts.push(`stdout:\n${result.stdout}`);
    if (result.stderr) parts.push(`stderr:\n${result.stderr}`);
    if (result.error) parts.push(`error: ${result.error.message}`);
    return truncate(parts.join('\n'));
  }
  throw new Error(`Unknown tool: ${name}`);
}

const { values } = parseArgs({
  options: {
    model: { type: 'string' },
    'base-url': { type: 'string', default: 'http://127.0.0.1:11434/v1' },
    'api-key-env': { type: 'string', default: 'OPENAI_API_KEY' },
    cwd: { type: 'string' },
    prompt: { type: 'string' },
    'skill-file': { type: 'string' },
    'mcp-node': { type: 'string' },
    'mcp-cli': { type: 'string' },
    'mcp-session-file': { type: 'string' },
  },
});

if (!values.model || !values.cwd || !values.prompt) {
  console.error('benchOpenAiAgent: --model, --cwd, and --prompt are required');
  process.exit(1);
}

const endpoint = `${values['base-url'].replace(/\/+$/u, '')}/chat/completions`;
const apiKey = process.env[values['api-key-env']]?.trim() || '';
const headers = {
  'content-type': 'application/json',
  ...(apiKey ? { authorization: `Bearer ${apiKey}` } : {}),
};

let mcpClient = null;
const mcpToolNames = new Set();
const tools = baseTools();
let inputTokens = 0;
let outputTokens = 0;
let toolCalls = 0;
let linguaCalls = 0;
let mcpCalls = 0;
let turns = 0;
let agentError = false;

emit({ event: 'init', model: values.model, baseUrl: values['base-url'] });

try {
  if (values['mcp-node'] && values['mcp-cli']) {
    mcpClient = startMcpStdioClient({
      nodePath: values['mcp-node'],
      cliBundle: values['mcp-cli'],
      sessionFile: values['mcp-session-file'],
    });
    const discovered = await mcpClient.init();
    for (const tool of discovered) {
      if (!tool?.name) continue;
      mcpToolNames.add(tool.name);
      tools.push({
        type: 'function',
        function: {
          name: tool.name,
          description: tool.description ?? '',
          parameters: tool.inputSchema ?? { type: 'object', properties: {} },
        },
      });
    }
  }

  const systemParts = [
    'You are a concise coding agent operating inside a single project workspace. Use tools to inspect and edit files, verify your fix, and stop once done.',
  ];
  if (values['skill-file'] && existsSync(values['skill-file'])) {
    systemParts.push(readFileSync(values['skill-file'], 'utf8'));
  }

  const messages = [
    { role: 'system', content: systemParts.join('\n\n') },
    { role: 'user', content: values.prompt },
  ];

  for (let step = 0; step < MAX_TURNS; step += 1) {
    turns += 1;
    const response = await fetch(endpoint, {
      method: 'POST',
      headers,
      body: JSON.stringify({ model: values.model, messages, tools, tool_choice: 'auto' }),
      signal: AbortSignal.timeout(120_000),
    });
    if (!response.ok) {
      throw new Error(`HTTP ${response.status}: ${truncate(await response.text())}`);
    }
    const data = await response.json();
    inputTokens += data.usage?.prompt_tokens ?? 0;
    outputTokens += data.usage?.completion_tokens ?? 0;
    emit({ event: 'turn', turn: turns, promptTokens: data.usage?.prompt_tokens ?? 0, completionTokens: data.usage?.completion_tokens ?? 0 });

    const assistant = data.choices?.[0]?.message;
    if (!assistant) throw new Error('Missing assistant message in response');
    messages.push(assistant);

    const calls = Array.isArray(assistant.tool_calls) ? assistant.tool_calls : [];
    if (calls.length === 0) break;

    for (const call of calls) {
      const name = call.function?.name ?? '';
      let args = {};
      try {
        args = typeof call.function?.arguments === 'string' && call.function.arguments.trim()
          ? JSON.parse(call.function.arguments)
          : (call.function?.arguments ?? {});
      } catch (error) {
        messages.push({ role: 'tool', tool_call_id: call.id, content: `Invalid JSON arguments: ${error.message}` });
        continue;
      }
      toolCalls += 1;
      const isMcp = mcpToolNames.has(name);
      if (isMcp) {
        mcpCalls += 1;
        linguaCalls += 1;
      } else if (name === 'run_command' && LINGUA_CALL.test(String(args.command ?? ''))) {
        linguaCalls += 1;
      }
      emit({ event: 'tool_call', name, isMcp });
      let output;
      try {
        output = isMcp ? truncate(await mcpClient.callTool(name, args)) : runWorkspaceTool(values.cwd, name, args);
      } catch (error) {
        output = `Error: ${error instanceof Error ? error.message : String(error)}`;
      }
      messages.push({ role: 'tool', tool_call_id: call.id, content: output });
    }
  }
} catch (error) {
  agentError = true;
  process.stderr.write(`benchOpenAiAgent: ${error instanceof Error ? error.message : String(error)}\n`);
} finally {
  mcpClient?.close();
}

emit({
  event: 'result',
  model: values.model,
  toolCalls,
  linguaCalls,
  mcpCalls,
  inputTokens,
  outputTokens,
  agentTurns: turns,
  agentError,
});
process.exit(agentError ? 1 : 0);
