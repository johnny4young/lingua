import { mkdtemp, rm } from 'node:fs/promises';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';

vi.mock('electron', () => ({
  app: { isPackaged: false },
}));

import { _resetLocalMcpForTests, startLocalMcpServer } from '../../src/main/localMcp';
import { clearRegistryForTests, mintRootCapability } from '../../src/main/ipc/projectCapabilities';
import { sanitizeWorkbenchTab, sanitizeWorkbenchTabs } from '../../src/main/localMcpWorkbench';
import { isLocalMcpSensitivePath } from '../../src/main/localMcpTools';
import {
  LOCAL_MCP_TOOL_NAMES,
  LOCAL_MCP_WORKBENCH_TOOL_NAMES,
  type LocalMcpTabDetail,
  type LocalMcpWorkbenchAnswer,
  type LocalMcpWorkbenchRequest,
} from '../../src/shared/localMcp';

let projectRoot: string;

beforeEach(async () => {
  clearRegistryForTests();
  projectRoot = await mkdtemp(path.join(process.cwd(), '.tmp-local-mcp-workbench-'));
});

afterEach(async () => {
  await _resetLocalMcpForTests();
  clearRegistryForTests();
  await rm(projectRoot, { recursive: true, force: true });
});

const scratchpad = {
  id: 'tab-1',
  title: 'Untitled-1',
  kind: 'code',
  language: 'python',
  unsaved: true,
  active: true,
  lastRun: { status: 'error', durationMs: 12, line: 3 },
  content: 'API_KEY = "sk-live-0123456789abcdefghijklmnop"\nprint(int(input()))\n',
  input: { stdin: 'twelve\n', args: ['--strict'], inputSet: 'edge case' },
  run: {
    status: 'error',
    number: 4,
    durationMs: 12,
    error: { message: "ValueError: invalid literal for int() with base 10: 'twelve'", line: 2 },
    console: [{ type: 'error', text: 'Traceback (most recent call last)', line: 2 }],
  },
};

async function connect(queryWorkbench?: (request: LocalMcpWorkbenchRequest) => Promise<LocalMcpWorkbenchAnswer>) {
  const { rootId } = mintRootCapability(projectRoot);
  const result = await startLocalMcpServer({
    rootId,
    ownerId: 7,
    appVersion: '0.15.0-test',
    acknowledged: true,
    isOwnerAlive: () => true,
    onStateChanged: vi.fn(),
    ...(queryWorkbench ? { queryWorkbench } : {}),
  });
  if (!result.ok) throw new Error(result.reason);
  const client = new Client({ name: 'lingua-test', version: '1.0.0' });
  await client.connect(
    new StreamableHTTPClientTransport(new URL(result.state.endpoint), {
      authProvider: { token: async () => result.state.accessToken },
    })
  );
  return { client, state: result.state };
}

interface ToolBody {
  tabs: unknown[];
  tab: LocalMcpTabDetail;
  redactions: number;
}

const parse = (result: Awaited<ReturnType<Client['callTool']>>) =>
  JSON.parse((result.content as Array<{ text: string }>)[0]!.text) as ToolBody;

describe('local MCP workbench tools', () => {
  it('stay unregistered without the workbench acknowledgement', async () => {
    const { client, state } = await connect();
    try {
      expect(state.tools).toEqual(LOCAL_MCP_TOOL_NAMES);
      expect((await client.listTools()).tools.map(tool => tool.name)).toEqual(LOCAL_MCP_TOOL_NAMES);
    } finally {
      await client.close();
    }
  });

  it('list tabs and read the active tab with its run, redacted, through the SDK client', async () => {
    const queryWorkbench = vi.fn(async (request: LocalMcpWorkbenchRequest): Promise<LocalMcpWorkbenchAnswer> =>
      request.kind === 'tabs' ? { ok: true, tabs: [scratchpad] as never } : { ok: true, tab: scratchpad as never }
    );
    const { client, state } = await connect(queryWorkbench);
    try {
      expect(state.tools).toEqual([...LOCAL_MCP_TOOL_NAMES, ...LOCAL_MCP_WORKBENCH_TOOL_NAMES]);
      const tools = (await client.listTools()).tools;
      expect(tools.filter(tool => tool.name.startsWith('lingua_workbench') || tool.name === 'lingua_read_tab')).toHaveLength(2);
      expect(tools.every(tool => tool.annotations?.readOnlyHint === true && tool.annotations?.destructiveHint === false)).toBe(true);

      const listed = parse(await client.callTool({ name: 'lingua_workbench', arguments: {} }));
      expect(listed.tabs).toEqual([
        { id: 'tab-1', title: 'Untitled-1', kind: 'code', language: 'python', unsaved: true, active: true, lastRun: { status: 'error', durationMs: 12, line: 3 } },
      ]);

      const read = parse(await client.callTool({ name: 'lingua_read_tab', arguments: {} }));
      expect(queryWorkbench).toHaveBeenLastCalledWith({ kind: 'tab' });
      expect(read.tab.content).not.toContain('sk-live');
      expect(read.tab.content).toContain('<redacted>');
      expect(read.tab.input).toEqual({ stdin: 'twelve\n', args: ['--strict'], inputSet: 'edge case' });
      expect(read.tab.run?.error).toMatchObject({ line: 2, message: expect.stringContaining('ValueError') });
      expect(read.redactions).toBeGreaterThan(0);
    } finally {
      await client.close();
    }
  });

  it('reports a missing tab and an unavailable window as tool errors', async () => {
    const answers: LocalMcpWorkbenchAnswer[] = [{ ok: false, reason: 'no-tab' }, { ok: false, reason: 'unavailable' }];
    const { client } = await connect(async () => answers.shift()!);
    try {
      const missing = await client.callTool({ name: 'lingua_read_tab', arguments: { tabId: 'gone' } });
      expect(missing.isError).toBe(true);
      expect((missing.content as Array<{ text: string }>)[0]!.text).toContain('lingua_workbench');
      const unavailable = await client.callTool({ name: 'lingua_workbench', arguments: {} });
      expect(unavailable.isError).toBe(true);
    } finally {
      await client.close();
    }
  });
});

const policy = {
  rootId: 'root-1',
  isSensitivePath: isLocalMcpSensitivePath,
  hostPaths: [
    { from: '/Users/dev', to: '~' },
    { from: '/Users/dev/work/app', to: '<project>' },
  ],
};
// Built from parts so the fixture never reads as a literal key.
const keyMarker = (edge: string) => `-----${edge} RSA ${['PRIVATE', 'KEY'].join(' ')}-----`;
const privateKey = [keyMarker('BEGIN'), ...Array.from({ length: 60 }, () => 'fixturesecretkeybody0123456789abcdefghijklmnopqrstuvwxyz'), keyMarker('END')];

describe('workbench answer sanitizing', () => {
  it('withholds the text of secret-bearing files but keeps their metadata', () => {
    const result = sanitizeWorkbenchTab(
      { ...scratchpad, title: '.env', file: 'config/.env', rootId: 'root-1', content: 'TOKEN=abc' },
      policy
    );
    expect(result?.tab).toMatchObject({ file: 'config/.env', withheld: 'sensitive-path' });
    expect(result?.tab).not.toHaveProperty('content');
    expect(result?.tab).not.toHaveProperty('run');
  });

  it('drops malformed entries, unknown fields and enums, and bounds sizes', () => {
    const { tabs } = sanitizeWorkbenchTabs(
      [{ ...scratchpad, extra: 'nope' }, { id: 'x', title: 'y', kind: 'shell' }, 'junk', null],
      policy
    );
    expect(tabs).toHaveLength(1);
    expect(tabs[0]).not.toHaveProperty('extra');

    const huge = sanitizeWorkbenchTab(
      {
        ...scratchpad,
        content: 'x'.repeat(200_000),
        run: { status: 'success', console: Array.from({ length: 500 }, (_, index) => ({ type: 'log', text: `line ${index}` })) },
      },
      policy
    );
    expect(huge?.tab.content?.length).toBeLessThan(70_000);
    expect(huge?.tab.content).toContain('[truncated]');
    expect(huge?.tab.run?.console).toHaveLength(200);
    expect(huge?.tab.run?.console?.at(-1)?.text).toBe('line 499');
  });

  it('redacts secrets printed in output and stdin', () => {
    const result = sanitizeWorkbenchTab(
      {
        ...scratchpad,
        input: { stdin: 'password=hunter2\n' },
        run: { status: 'success', console: [{ type: 'log', text: 'Authorization: Bearer abcdefghijklmnopqrstuvwxyz0123' }] },
      },
      policy
    );
    expect(JSON.stringify(result)).not.toContain('hunter2');
    expect(JSON.stringify(result)).not.toContain('abcdefghijklmnopqrstuvwxyz0123');
  });

  it('withholds files outside the approved project and never returns their root', () => {
    const result = sanitizeWorkbenchTab({ ...scratchpad, file: 'hosts.yml', rootId: 'other-root', content: 'oauth: x' }, policy);
    expect(result?.tab).toMatchObject({ withheld: 'outside-project' });
    expect(result?.tab).not.toHaveProperty('file');
    expect(result?.tab).not.toHaveProperty('content');
    const listed = sanitizeWorkbenchTabs([{ ...scratchpad, file: 'main.py', rootId: 'root-1' }], policy);
    expect(listed.tabs[0]).toMatchObject({ file: 'main.py' });
    expect(listed.tabs[0]).not.toHaveProperty('rootId');
  });

  it('masks a private key cut by a bound or printed across console entries', () => {
    const cut = sanitizeWorkbenchTab(
      { ...scratchpad, run: { status: 'success', console: [{ type: 'log', text: privateKey.join('\n') }] } },
      policy
    );
    const split = sanitizeWorkbenchTab(
      { ...scratchpad, run: { status: 'success', console: [...privateKey, 'done'].map(text => ({ type: 'log', text })) } },
      policy
    );
    for (const result of [cut, split]) expect(JSON.stringify(result)).not.toContain('secretkeybody');
    expect(split?.tab.run?.console?.at(-1)?.text).toBe('done');
  });

  it('masks the value after a secret-named flag and rewrites host paths', () => {
    const result = sanitizeWorkbenchTab(
      {
        ...scratchpad,
        input: { args: ['--password', 'hunter2', '--verbose', 'on'] },
        run: { status: 'error', error: { message: 'boom', stack: 'File "/Users/dev/work/app/main.py", line 3\n  /Users/dev/.cache/x' } },
      },
      policy
    );
    expect(result?.tab.input?.args).toEqual(['--password', '<redacted>', '--verbose', 'on']);
    expect(result?.tab.run?.error?.stack).toBe('File "<project>/main.py", line 3\n  ~/.cache/x');
  });

  it('redacts a long identifier-like run in linear time', () => {
    const started = performance.now();
    sanitizeWorkbenchTab(
      { ...scratchpad, run: { status: 'success', console: Array.from({ length: 200 }, () => ({ type: 'log', text: 'a'.repeat(2_000) })) } },
      policy
    );
    expect(performance.now() - started).toBeLessThan(250);
  });
});
