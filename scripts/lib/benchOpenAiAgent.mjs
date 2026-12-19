#!/usr/bin/env node
// Minimal OpenAI-compatible (Ollama, vLLM, LM Studio, etc.) agent runner for
// bench:agentic. Exposes workspace-scoped file/command tools plus any tools
// discovered from a `lingua mcp` stdio bridge, emitting JSONL metrics on stdout.

import { spawn } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { parseArgs } from 'node:util';

import { isLinguaCommand, isLinguaMissingOutput } from './benchAgentic.mjs';
import { baseTools, disposeWorkspaceTools, runWorkspaceTool, truncate } from './benchWorkspaceTools.mjs';

const MAX_TURNS = 20;

function emit(event) {
  process.stdout.write(`${JSON.stringify(event)}\n`);
}

function startMcpStdioClient({ nodePath, cliBundle, sessionFile }) {
  const args = [cliBundle, 'mcp', ...(sessionFile ? ['--session-file', sessionFile] : [])];
  const child = spawn(nodePath, args, { stdio: ['pipe', 'pipe', 'inherit'] });
  const pending = new Map();
  let nextId = 1;
  let failure = null;
  const failAll = error => {
    failure ??= error;
    for (const { reject } of pending.values()) reject(failure);
    pending.clear();
  };
  child.on('error', failAll);
  child.on('exit', code => failAll(new Error(`lingua mcp exited with code ${code}`)));
  child.stdin.on('error', failAll);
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
      if (failure) {
        reject(failure);
        return;
      }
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
    if (!failure) child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method, params })}\n`);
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
// The bench timeout sends SIGTERM; report the partial run as failed rather than as a clean zero.
process.once('SIGTERM', () => {
  disposeWorkspaceTools();
  agentError = true;
  emitResult();
  process.exit(1);
});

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
      if (isMcp) mcpCalls += 1;
      // Emit before the call so a run killed mid-command still counts; a stub probe is retracted after.
      const isLingua = isMcp || (name === 'run_command' && isLinguaCommand(String(args.command ?? '')));
      if (isLingua) linguaCalls += 1;
      emit({ event: 'tool_call', name, isMcp, isLingua });
      let output;
      try {
        output = isMcp ? truncate(await mcpClient.callTool(name, args)) : await runWorkspaceTool(values.cwd, name, args);
      } catch (error) {
        output = `Error: ${error instanceof Error ? error.message : String(error)}`;
      }
      if (isLingua && !isMcp && isLinguaMissingOutput(output)) {
        linguaCalls -= 1;
        emit({ event: 'tool_call_retracted', name });
      }
      messages.push({ role: 'tool', tool_call_id: call.id, content: output });
    }
  }
} catch (error) {
  agentError = true;
  process.stderr.write(`benchOpenAiAgent: ${error instanceof Error ? error.message : String(error)}\n`);
} finally {
  mcpClient?.close();
  disposeWorkspaceTools();
}

emitResult();
process.exit(agentError ? 1 : 0);

function emitResult() {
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
}
