import { mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';

vi.mock('electron', () => ({
  app: { isPackaged: false },
}));

import { _resetLocalMcpForTests, startLocalMcpServer } from '../../src/main/localMcp';
import { clearRegistryForTests, mintRootCapability } from '../../src/main/ipc/projectCapabilities';
import { sanitizeWorkbenchTab, sanitizeWorkbenchTabs, sanitizeWorkbenchTests } from '../../src/main/localMcpWorkbench';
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

      const listedRaw = await client.callTool({ name: 'lingua_workbench', arguments: {} });
      const listedText = (listedRaw.content as Array<{ text: string }>)[0]!.text;
      expect(listedText.startsWith('{\n  ')).toBe(false);
      const listed = JSON.parse(listedText) as ToolBody;
      expect(listed).toMatchObject({
        schemaVersion: 1,
        truncated: false,
        untrusted: ['tabs'],
      });
      expect(listed.tabs).toEqual([
        { id: 'tab-1', title: 'Untitled-1', kind: 'code', language: 'python', unsaved: true, active: true, lastRun: { status: 'error', durationMs: 12, line: 3 } },
      ]);

      const readRaw = await client.callTool({ name: 'lingua_read_tab', arguments: {} });
      const readText = (readRaw.content as Array<{ text: string }>)[0]!.text;
      expect(readText.startsWith('{\n  ')).toBe(false);
      const read = JSON.parse(readText) as ToolBody;
      expect(queryWorkbench).toHaveBeenLastCalledWith({ kind: 'tab' });
      expect(read).toMatchObject({
        schemaVersion: 1,
        truncated: false,
        redaction: { count: read.redactions },
      });
      expect(read.tab.content).not.toContain('sk-live');
      expect(read.tab.content).toContain('<redacted>');
      expect(read.tab.input).toEqual({ stdin: 'twelve\n', args: ['--strict'], inputSet: 'edge case' });
      expect(read.tab.run?.error).toMatchObject({ line: 2, message: expect.stringContaining('ValueError') });
      expect(read.redactions).toBeGreaterThan(0);

      const slicedOnly = parse(await client.callTool({ name: 'lingua_read_tab', arguments: { sections: ['run', 'input'] } }));
      expect(slicedOnly.tab.content).toBeUndefined();
      expect(slicedOnly.tab.run?.error).toBeDefined();
      expect(slicedOnly.tab.input?.stdin).toBe('twelve\n');

      const badRange = await client.callTool({ name: 'lingua_read_tab', arguments: { startLine: 5, endLine: 2 } });
      expect(badRange.isError).toBe(true);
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

  it('fails closed on external symlinks, in-project sensitive symlinks, oversized paths, and root revocation', async () => {
    const outsideDir = await mkdtemp(path.join(os.tmpdir(), 'lingua-mcp-outside-'));
    try {
      await writeFile(path.join(outsideDir, 'secret.txt'), 'TOP_SECRET_VALUE', 'utf8');
      await writeFile(path.join(projectRoot, '.env'), 'ENV_SECRET=123', 'utf8');
      await symlink(path.join(outsideDir, 'secret.txt'), path.join(projectRoot, 'escape-link.txt'));
      await symlink(path.join(projectRoot, '.env'), path.join(projectRoot, 'env-alias.txt'));

      const tabs = [
        { id: 't1', title: 'escape-link.txt', kind: 'code', language: 'plaintext', file: 'escape-link.txt', rootId: '', unsaved: false, active: true, content: 'TOP_SECRET_VALUE' },
        { id: 't2', title: 'env-alias.txt', kind: 'code', language: 'plaintext', file: 'env-alias.txt', rootId: '', unsaved: false, active: false, content: 'ENV_SECRET=123' },
        { id: 't3', title: 'long', kind: 'code', language: 'plaintext', file: `${'a/'.repeat(2050)}.env`, rootId: '', unsaved: false, active: false, content: 'LONG_SECRET=1' },
      ];
      let issuedRootId = '';
      const queryWorkbench = vi.fn(async (request: LocalMcpWorkbenchRequest): Promise<LocalMcpWorkbenchAnswer> => {
        const stamped = tabs.map(t => ({ ...t, rootId: issuedRootId }));
        if (request.kind === 'tabs') return { ok: true, tabs: stamped as never };
        const tabId = request.kind === 'tab' ? request.tabId : undefined;
        const found = tabId ? stamped.find(t => t.id === tabId) : stamped[0];
        return found ? { ok: true, tab: found as never } : { ok: false, reason: 'no-tab' };
      });

      const { rootId } = mintRootCapability(projectRoot);
      issuedRootId = rootId;
      const result = await startLocalMcpServer({
        rootId,
        ownerId: 8,
        appVersion: '0.15.0-test',
        acknowledged: true,
        isOwnerAlive: () => true,
        onStateChanged: vi.fn(),
        queryWorkbench,
      });
      if (!result.ok) throw new Error(result.reason);
      const client = new Client({ name: 'lingua-test', version: '1.0.0' });
      await client.connect(
        new StreamableHTTPClientTransport(new URL(result.state.endpoint), {
          authProvider: { token: async () => result.state.accessToken },
        })
      );
      try {
        const listed = parse(await client.callTool({ name: 'lingua_workbench', arguments: {} }));
        expect(JSON.stringify(listed)).not.toContain('escape-link.txt');
        expect(listed.tabs).toContainEqual({ active: true, withheld: 'outside-project' });
        const alias = listed.tabs.find(t => (t as { id?: string }).id === 't2');
        expect(alias).toMatchObject({ withheld: 'sensitive-path' });

        const readEscape = parse(await client.callTool({ name: 'lingua_read_tab', arguments: { tabId: 't1' } }));
        expect(readEscape.tab).toEqual({ active: true, withheld: 'outside-project' });
        const readAlias = parse(await client.callTool({ name: 'lingua_read_tab', arguments: { tabId: 't2' } }));
        expect(readAlias.tab).toMatchObject({ withheld: 'sensitive-path' });
        expect(readAlias.tab).not.toHaveProperty('content');
        const readLong = parse(await client.callTool({ name: 'lingua_read_tab', arguments: { tabId: 't3' } }));
        expect(readLong.tab).toMatchObject({ withheld: 'outside-project' });
        expect(readLong.tab).not.toHaveProperty('content');

        clearRegistryForTests();
        const afterRevokeList = await client.callTool({ name: 'lingua_workbench', arguments: {} });
        expect(afterRevokeList.isError).toBe(true);
        const afterRevokeRead = await client.callTool({ name: 'lingua_read_tab', arguments: {} });
        expect(afterRevokeRead.isError).toBe(true);
      } finally {
        await client.close();
      }
    } finally {
      await rm(outsideDir, { recursive: true, force: true });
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

const asDetail = (result: ReturnType<typeof sanitizeWorkbenchTab>): LocalMcpTabDetail => {
  if (!result) throw new Error('expected tab');
  return result.tab as LocalMcpTabDetail;
};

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

    const huge = asDetail(
      sanitizeWorkbenchTab(
        {
          ...scratchpad,
          content: 'x'.repeat(200_000),
          run: { status: 'success', console: Array.from({ length: 500 }, (_, index) => ({ type: 'log', text: `line ${index}` })) },
        },
        policy
      )
    );
    expect(huge.content?.length).toBeLessThan(70_000);
    expect(huge.content).toContain('[truncated]');
    expect(huge.run?.console).toHaveLength(200);
    expect(huge.run?.console?.at(-1)?.text).toBe('line 499');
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

  it('withholds files outside the approved project and omits inactive ones from lingua_workbench', () => {
    const activeOutside = sanitizeWorkbenchTab(
      { ...scratchpad, file: 'hosts.yml', rootId: 'other-root', content: 'oauth: x', lastRun: { status: 'error' } },
      policy
    );
    expect(activeOutside?.tab).toEqual({ active: true, withheld: 'outside-project' });

    const listed = sanitizeWorkbenchTabs(
      [
        { ...scratchpad, id: 'in-1', file: 'main.py', rootId: 'root-1', active: true },
        { ...scratchpad, id: 'out-1', title: 'prod-keys.txt', file: 'prod-keys.txt', rootId: 'other-root', active: false, lastRun: { status: 'error' } },
        { ...scratchpad, id: 'out-2', title: 'restored.csv', outsideProject: true, active: false },
      ],
      policy
    );
    expect(listed.tabs).toHaveLength(1);
    expect(listed.tabs[0]).toMatchObject({ file: 'main.py' });
    expect(listed.tabs[0]).not.toHaveProperty('rootId');
    expect(listed.omittedOutsideProjectCount).toBe(2);
    expect(JSON.stringify(listed)).not.toContain('prod-keys.txt');
    expect(JSON.stringify(listed)).not.toContain('restored.csv');
  });

  it('omits lastRun on sensitive-path tabs and checks sensitivity before truncating long paths or titles', () => {
    const longSensitive = sanitizeWorkbenchTab(
      { ...scratchpad, title: `${'x'.repeat(210)}.pem`, file: `${'a/'.repeat(2050)}.env`, rootId: 'root-1', content: 'SECRET=1' },
      policy
    );
    expect(longSensitive?.tab).toMatchObject({ withheld: 'sensitive-path' });
    expect(longSensitive?.tab).not.toHaveProperty('lastRun');
    expect(longSensitive?.tab).not.toHaveProperty('content');
  });

  it('masks a private key cut by a bound, printed across >200 console entries, or interleaved on one line', () => {
    const cut = sanitizeWorkbenchTab(
      { ...scratchpad, run: { status: 'success', console: [{ type: 'log', text: privateKey.join('\n') }] } },
      policy
    );
    const split = sanitizeWorkbenchTab(
      { ...scratchpad, run: { status: 'success', console: [...privateKey, 'done'].map(text => ({ type: 'log', text })) } },
      policy
    );
    const earlyBegin = sanitizeWorkbenchTab(
      {
        ...scratchpad,
        run: {
          status: 'success',
          console: [
            { type: 'log', text: keyMarker('BEGIN') },
            ...Array.from({ length: 220 }, (_, i) => ({ type: 'log', text: `keybody_${i}_secret` })),
            { type: 'log', text: keyMarker('END') },
            { type: 'log', text: 'after-key' },
          ],
        },
      },
      policy
    );
    const interleaved = sanitizeWorkbenchTab(
      {
        ...scratchpad,
        run: {
          status: 'success',
          console: [
            { type: 'log', text: `${keyMarker('BEGIN')} a ${keyMarker('END')} ${keyMarker('BEGIN')}` },
            { type: 'log', text: 'second_key_line_must_redact' },
            { type: 'log', text: keyMarker('END') },
          ],
        },
      },
      policy
    );
    for (const result of [cut, split]) expect(JSON.stringify(result)).not.toContain('secretkeybody');
    expect(asDetail(split).run?.console?.at(-1)?.text).toBe('done');
    expect(JSON.stringify(earlyBegin)).not.toContain('keybody_');
    expect(asDetail(earlyBegin).run?.console?.at(-1)?.text).toBe('after-key');
    expect(JSON.stringify(interleaved)).not.toContain('second_key_line_must_redact');
  });

  it('does not blank the rest of a content slice after code that only mentions a key header', () => {
    const content = [`const MARKER = '${keyMarker('BEGIN')}';`, 'const parsed = parse(input);', 'return parsed;'].join('\n');
    const result = sanitizeWorkbenchTab({ ...scratchpad, content, run: undefined }, policy, { startLine: 2, endLine: 3 });
    expect(asDetail(result).content).toBe('const parsed = parse(input);\nreturn parsed;');
  });

  it('keeps the slice after a comment that ends with a key header, and still masks real keys', () => {
    const slice = (content: string, startLine: number, endLine: number) =>
      asDetail(sanitizeWorkbenchTab({ ...scratchpad, content, run: undefined }, policy, { startLine, endLine }));
    const comment = [`// ${keyMarker('BEGIN')}`, 'const parsed = parse(input);', 'return parsed;', 'done();'].join('\n');
    expect(slice(comment, 1, 4).content).toBe(comment);
    expect(slice(comment, 2, 4).content).toBe('const parsed = parse(input);\nreturn parsed;\ndone();');

    const bodyLine = 'MIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQC7';
    const open = ['const a = 1;', keyMarker('BEGIN'), `${bodyLine}1`, `${bodyLine}2`, 'tail();'].join('\n');
    const closed = ['const a = 1;', keyMarker('BEGIN'), `${bodyLine}1`, `${bodyLine}2`, keyMarker('END'), 'tail();'].join('\n');
    for (const content of [open, closed]) {
      for (const startLine of [1, 3, 4]) {
        const sliced = slice(content, startLine, content.split('\n').length).content ?? '';
        expect(sliced).not.toContain(bodyLine);
      }
    }
    expect(slice(closed, 6, 6).content).toBe('tail();');
  });

  it('masks key bodies when a slice starts after an unterminated header with indented or encrypted bodies', () => {
    const body = 'MIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQC7';
    const sliceFrom = (lines: string[], startLine: number) =>
      asDetail(sanitizeWorkbenchTab({ ...scratchpad, content: lines.join('\n'), run: undefined }, policy, { startLine, endLine: lines.length }));
    const indented = ['const pem = `', `  ${keyMarker('BEGIN')}`, `  ${body}1`, `  ${body}2`, '`;'];
    expect(sliceFrom(indented, 3).content ?? '').not.toContain(body);
    const encrypted = [keyMarker('BEGIN'), 'Proc-Type: 4,ENCRYPTED', 'DEK-Info: AES-128-CBC,0123456789ABCDEF', '', `${body}1`, `${body}2`];
    for (const startLine of [1, 2, 3, 4, 5]) expect(sliceFrom(encrypted, startLine).content ?? '').not.toContain(body);
    const bare = [keyMarker('BEGIN'), 'looks like text', 'more text'];
    expect(sliceFrom(bare, 2).content).toBe('<redacted>\n<redacted>');
  });

  it('scans many unterminated key headers in linear time', () => {
    const lines = Array.from({ length: 20_000 }, (_, i) => (i % 2 === 0 ? `// ${keyMarker('BEGIN')}` : `const line${i} = ${i};`));
    const started = performance.now();
    sanitizeWorkbenchTab({ ...scratchpad, content: lines.join('\n'), run: undefined }, policy, { startLine: lines.length - 1, endLine: lines.length });
    const consoleLines = lines.slice(0, 200).map(text => ({ type: 'log', text }));
    sanitizeWorkbenchTab({ ...scratchpad, run: { status: 'success', console: consoleLines } }, policy);
    expect(performance.now() - started).toBeLessThan(1_000);
  });

  it('redacts >300-char JWTs in lineValues before clipping and restricts SQL/HTTP workspace payloads', () => {
    const longJwt = `eyJhbGciOiJIUzI1NiJ9.${'a'.repeat(180)}.${'b'.repeat(160)}`;
    const jwtTab = sanitizeWorkbenchTab(
      { ...scratchpad, run: { status: 'success', lineValues: [{ line: 1, value: `tok = "${longJwt}"` }] } },
      policy
    );
    expect(JSON.stringify(jwtTab)).not.toContain('eyJhbGci');
    expect(asDetail(jwtTab).run?.lineValues?.[0]?.value).toBe('tok = "<redacted>"');

    const sqlTab = sanitizeWorkbenchTab(
      {
        id: 'sql-1',
        title: 'Query',
        kind: 'sql',
        language: 'sql',
        unsaved: false,
        active: true,
        content: 'SELECT 1;',
        input: { stdin: 'leaked' },
        run: { status: 'success', output: 'rows' },
        notebookCells: [{ id: 'c1', kind: 'code', language: 'sql', source: 'SELECT 1' }],
      },
      policy
    );
    expect(sqlTab?.tab).not.toHaveProperty('content');
    expect(sqlTab?.tab).not.toHaveProperty('input');
    expect(sqlTab?.tab).not.toHaveProperty('run');
    expect(sqlTab?.tab).not.toHaveProperty('notebookCells');
  });

  it('redacts SQL credentials in notebook cells and normalizes Windows and file:// host paths', () => {
    const nb = sanitizeWorkbenchTab(
      {
        id: 'nb-1',
        title: 'SQL NB',
        kind: 'notebook',
        language: 'sql',
        unsaved: true,
        active: true,
        notebookCells: [{ id: 'c1', kind: 'code', language: 'sql', source: "CREATE SECRET s (TYPE S3, SECRET 'super-secret')", status: 'ok', output: 'ok' }],
      },
      policy
    );
    expect(JSON.stringify(nb)).not.toContain('super-secret');

    const winPolicy = {
      rootId: 'root-1',
      isSensitivePath: isLocalMcpSensitivePath,
      caseInsensitiveHostPaths: true,
      hostPaths: [
        { from: 'C:\\Users\\Dev User', to: '~' },
        { from: 'C:\\Users\\Dev User\\proj', to: '<project>' },
      ],
    };
    const scrubbed = asDetail(
      sanitizeWorkbenchTab(
        {
          ...scratchpad,
          input: { args: ['--authorization', 'Bearer-short', '--credentials', 'raw-cred'] },
          run: {
            status: 'error',
            error: {
              message: 'boom',
              stack: 'c:/users/dev user/proj/app.mjs\nC:\\\\Users\\\\Dev User\\\\.env\nC:\\Users\\Dev User\\sub.txt\nfile:///C:/Users/Dev%20User/proj/mod.mjs',
            },
          },
        },
        winPolicy
      )
    );
    expect(scrubbed.input?.args).toEqual(['--authorization', '<redacted>', '--credentials', '<redacted>']);
    expect(scrubbed.run?.error?.stack).toBe('<project>/app.mjs\n~\\\\.env\n~\\sub.txt\n<project>/mod.mjs');
  });

  it('redacts long identifier-like and --a runs in linear time', () => {
    const started = performance.now();
    sanitizeWorkbenchTab(
      {
        ...scratchpad,
        run: {
          status: 'success',
          console: [
            ...Array.from({ length: 100 }, () => ({ type: 'log', text: 'a'.repeat(2_000) })),
            ...Array.from({ length: 200 }, () => ({ type: 'log', text: '--a'.repeat(666) })),
          ],
        },
      },
      policy
    );
    expect(performance.now() - started).toBeLessThan(250);
  });

  it('tracks envelope metadata, slices lines safely past earlier PEM keys, and sanitizes debug frames & diagnostics', () => {
    const slicedPem = sanitizeWorkbenchTab(
      {
        ...scratchpad,
        content: [
          'const a = 1;',
          keyMarker('BEGIN'),
          'body_line_must_be_redacted_1',
          'body_line_must_be_redacted_2',
          keyMarker('END'),
          'console.log(a);',
        ].join('\n'),
      },
      policy,
      { sections: ['content'], startLine: 3, endLine: 6 }
    );
    expect(slicedPem?.tab).toMatchObject({
      contentRange: { startLine: 3, endLine: 6, totalLines: 6 },
    });
    expect(JSON.stringify(slicedPem)).not.toContain('body_line_must_be_redacted');
    const slicedDetail = asDetail(slicedPem);
    expect(slicedDetail.content).toContain('console.log(a);');
    expect(slicedDetail.run).toBeUndefined();
    expect(slicedPem?.untrusted).toEqual(['tab.content']);

    const capped = sanitizeWorkbenchTab(
      {
        ...scratchpad,
        pausedAtLine: 2,
        input: { args: Array.from({ length: 40 }, (_, i) => `arg-${i}`) },
        debug: {
          line: 2,
          reason: 'user-breakpoint',
          runtime: 'python',
          locals: {
            apiKey: 'secret-local-1',
            pathInfo: '/Users/dev/work/app/src/main.py',
            count: '3',
          },
          callStack: [
            { functionName: 'run /Users/dev/work/app/src/main.py', line: 2 },
          ],
          watches: [
            { expression: 'apiSecret', value: 'must-redact' },
            { expression: 'len(items)', value: '3' },
          ],
        },
        run: {
          status: 'error',
          stale: true,
          console: Array.from({ length: 210 }, (_, i) => ({ type: 'log', text: `c-${i}` })),
          diagnostics: Array.from({ length: 55 }, (_, i) => ({
            line: i + 1,
            severity: 'error',
            message: `err bearer sk-live-0123456789abcdefghijklmnop ${i}`,
          })),
        },
      },
      policy
    );
    expect(capped?.schemaVersion).toBe(1);
    expect(capped?.truncated).toBe(true);
    expect(capped?.truncatedFields).toEqual(expect.arrayContaining(['input.args', 'run.diagnostics', 'run.console']));
    expect(capped?.untrusted).toEqual(expect.arrayContaining(['tab.debug', 'tab.run', 'tab.input', 'tab.content']));
    const detail = asDetail(capped);
    expect(detail.pausedAtLine).toBe(2);
    expect(detail.run?.stale).toBe(true);
    expect(detail.run?.diagnostics).toHaveLength(50);
    expect(JSON.stringify(detail)).not.toContain('secret-local-1');
    expect(JSON.stringify(detail)).not.toContain('must-redact');
    expect(detail.debug?.locals).toEqual({
      apiKey: '<redacted>',
      pathInfo: '<project>/src/main.py',
      count: '3',
    });
    expect(detail.debug?.callStack[0]?.functionName).toBe('run <project>/src/main.py');
    expect(detail.debug?.watches?.[0]).toEqual({ expression: 'apiSecret', value: '<redacted>' });

    const withheldDebug = sanitizeWorkbenchTab(
      { ...scratchpad, file: '.env', rootId: 'root-1', pausedAtLine: 2, debug: { line: 2, reason: 'step', locals: { x: '1' }, callStack: [] } },
      policy
    );
    expect(withheldDebug?.tab).not.toHaveProperty('pausedAtLine');
    expect(withheldDebug?.tab).not.toHaveProperty('debug');
    expect(withheldDebug?.untrusted).toEqual([]);
  });

  it('sanitizes project test results fail-closed and excludes sensitive test paths', () => {
    const rawTests = {
      rootId: 'root-1',
      status: 'ready',
      framework: 'vitest',
      kind: 'failed',
      durationMs: 412,
      focusedFailure: { file: 'tests/auth.test.ts', path: ['auth', 'rejects expired token'] },
      cases: [
        {
          file: 'tests/auth.test.ts',
          path: ['auth', 'rejects expired token'],
          status: 'failed',
          failureFile: 'src/auth.ts',
          failureLine: 22,
          failureMessage: 'Bearer sk-live-0123456789abcdefghijklmnop mismatch at /Users/dev/work/app/src/auth.ts:22',
          expected: '401',
          received: '200',
        },
        {
          file: 'tests/ok.test.ts',
          path: ['math', 'adds'],
          status: 'passed',
        },
        {
          file: '.env',
          path: ['env'],
          status: 'failed',
          failureMessage: 'SECRET=leaked',
        },
      ],
      output: 'FAIL tests/auth.test.ts token=secret-value-xyz',
    };

    const failedOnly = sanitizeWorkbenchTests(rawTests, policy);
    expect(failedOnly.schemaVersion).toBe(1);
    expect(failedOnly.tests.summary).toEqual({ passed: 1, failed: 1, skipped: 0 });
    expect(failedOnly.tests.cases).toHaveLength(1);
    expect(failedOnly.tests.cases[0]?.failureMessage).not.toContain('sk-live');
    expect(failedOnly.tests.cases[0]?.failureMessage).toContain('<project>/src/auth.ts:22');
    expect(JSON.stringify(failedOnly)).not.toContain('.env');
    expect(JSON.stringify(failedOnly)).not.toContain('SECRET=leaked');
    expect(failedOnly.tests.output).toBeUndefined();

    const withOutput = sanitizeWorkbenchTests(rawTests, policy, { status: 'all', includeOutput: true });
    expect(withOutput.tests.cases).toHaveLength(2);
    expect(withOutput.tests.output).not.toContain('secret-value-xyz');
    expect(withOutput.untrusted).toEqual(['tests.cases', 'tests.output']);

    const mismatched = sanitizeWorkbenchTests({ ...rawTests, rootId: 'other-root' }, policy);
    expect(mismatched.tests.cases).toEqual([]);
    expect(mismatched.tests.status).toBe('idle');

    // Empty filter match must not trigger raw suite-wide output fallback when cases exist.
    const emptyFilterMatch = sanitizeWorkbenchTests(rawTests, policy, { status: 'failed', file: 'tests/ok.test.ts' });
    expect(emptyFilterMatch.tests.cases).toEqual([]);
    expect(emptyFilterMatch.tests.output).toBeUndefined();

    // Outside-project focusedFailure and cases are both excluded; cases beyond maxCases do not inflate redactions.
    const outsidePolicy = {
      ...policy,
      isOutsideProject: (p: string) => p.includes('escape'),
    };
    const outsideFiltered = sanitizeWorkbenchTests(
      {
        ...rawTests,
        focusedFailure: { file: 'escape.test.ts', path: ['outside'] },
        cases: [
          { file: 'escape.test.ts', path: ['outside'], status: 'failed', failureMessage: 'secret' },
          { file: 'tests/a.test.ts', path: ['a'], status: 'failed', failureMessage: 'plain failure' },
          {
            file: 'tests/b.test.ts',
            path: ['b'],
            status: 'failed',
            failureMessage: 'Bearer sk-live-0123456789abcdefghijklmnop',
          },
        ],
      },
      outsidePolicy,
      { status: 'failed', maxCases: 1 }
    );
    expect(outsideFiltered.tests.focusedFailure).toBeUndefined();
    expect(outsideFiltered.tests.cases).toHaveLength(1);
    expect(outsideFiltered.tests.casesTruncated).toBe(true);
    expect(outsideFiltered.redactions).toBe(0);
  });

  it('enforces outside-project containment on lingua_tests over MCP', async () => {
    const outsideDir = await mkdtemp(path.join(os.tmpdir(), 'lingua-mcp-tests-outside-'));
    try {
      await writeFile(path.join(outsideDir, 'leak.test.ts'), 'expect(1).toBe(2)\n', 'utf8');
      await symlink(path.join(outsideDir, 'leak.test.ts'), path.join(projectRoot, 'escape.test.ts'));
      await writeFile(path.join(projectRoot, 'ok.test.ts'), 'expect(1).toBe(1)\n', 'utf8');

      let issuedRootId = '';
      const queryWorkbench = vi.fn(async (request: LocalMcpWorkbenchRequest): Promise<LocalMcpWorkbenchAnswer> => {
        if (request.kind !== 'tests') return { ok: false, reason: 'unavailable' };
        return {
          ok: true,
          tests: {
            rootId: issuedRootId,
            status: 'ready',
            framework: 'vitest',
            kind: 'failed',
            summary: { passed: 0, failed: 2, skipped: 0 },
            focusedFailure: { file: 'escape.test.ts', path: ['leaked'] },
            cases: [
              { file: 'escape.test.ts', path: ['leaked'], status: 'failed', failureMessage: 'SECRET_OUTSIDE' },
              { file: 'ok.test.ts', path: ['local'], status: 'failed', failureMessage: 'expected 1 to be 2' },
            ],
          } as never,
        };
      });

      const { rootId } = mintRootCapability(projectRoot);
      issuedRootId = rootId;
      const started = await startLocalMcpServer({
        rootId,
        ownerId: 12,
        appVersion: '0.15.0-test',
        acknowledged: true,
        isOwnerAlive: () => true,
        onStateChanged: vi.fn(),
        queryWorkbench,
      });
      if (!started.ok) throw new Error(started.reason);
      const client = new Client({ name: 'lingua-test', version: '1.0.0' });
      await client.connect(
        new StreamableHTTPClientTransport(new URL(started.state.endpoint), {
          authProvider: { token: async () => started.state.accessToken },
        })
      );
      try {
        const res = await client.callTool({ name: 'lingua_tests', arguments: { status: 'failed' } });
        const body = JSON.parse((res.content as Array<{ text: string }>)[0]!.text) as {
          tests: { cases: Array<{ file: string }>; focusedFailure?: { file: string } };
        };
        expect(JSON.stringify(body)).not.toContain('escape.test.ts');
        expect(JSON.stringify(body)).not.toContain('SECRET_OUTSIDE');
        expect(body.tests.focusedFailure).toBeUndefined();
        expect(body.tests.cases.map(c => c.file)).toEqual(['ok.test.ts']);
      } finally {
        await client.close();
      }
    } finally {
      await rm(outsideDir, { recursive: true, force: true });
    }
  });

  it('sanitizes timeline steps and safe SQL/HTTP workspace summaries without leaking rows, headers, or bodies', () => {
    const withTimeline = sanitizeWorkbenchTab(
      {
        ...scratchpad,
        timelineSteps: 2,
        timeline: {
          currentIndex: 1,
          totalSteps: 2,
          recordedSteps: 2,
          truncated: false,
          ms: 14,
          currentStep: {
            index: 1,
            line: 2,
            frames: [{ name: '/Users/dev/work/app/parse.py', line: 2 }],
            vars: { apiToken: 'secret-1', total: '42' },
            log: 'log',
          },
          window: [
            { index: 0, line: 1, frames: [{ name: 'main', line: 1 }], vars: { x: '1' } },
            { index: 1, line: 2, frames: [{ name: '/Users/dev/work/app/parse.py', line: 2 }], vars: { apiToken: 'secret-1', total: '42' } },
          ],
        },
      },
      policy
    );
    const tl = asDetail(withTimeline);
    expect(tl.timelineSteps).toBe(2);
    expect(tl.timeline?.currentStep.vars).toEqual({ apiToken: '<redacted>', total: '42' });
    expect(tl.timeline?.currentStep.frames[0]?.name).toBe('<project>/parse.py');
    expect(withTimeline?.untrusted).toContain('tab.timeline');

    const sqlSafe = sanitizeWorkbenchTab(
      {
        id: 'sql-1',
        title: 'SQL',
        kind: 'sql',
        language: 'sql',
        unsaved: false,
        active: true,
        workspace: {
          kind: 'sql',
          activeQueryName: 'Users',
          engine: 'local-duckdb',
          storageMode: 'memory',
          openQueryCount: 1,
          sql: "CREATE SECRET s (TYPE S3, SECRET 'my-s3-secret'); SELECT id FROM users;",
          rows: [{ email: 'must-never-appear@example.com' }],
          lastResponse: {
            status: 'success',
            durationMs: 9,
            rowCount: 12,
            columns: [{ name: 'id', type: 'INTEGER' }],
          },
        },
      },
      policy
    );
    expect(JSON.stringify(sqlSafe)).not.toContain('my-s3-secret');
    expect(JSON.stringify(sqlSafe)).not.toContain('must-never-appear@example.com');
    expect(asDetail(sqlSafe).workspace).toMatchObject({
      kind: 'sql',
      engine: 'local-duckdb',
      lastResponse: { status: 'success', rowCount: 12, columns: [{ name: 'id', type: 'INTEGER' }] },
    });

    const remoteSql = sanitizeWorkbenchTab(
      {
        id: 'sql-2',
        title: 'SQL Remote',
        kind: 'sql',
        language: 'sql',
        unsaved: false,
        active: false,
        workspace: {
          kind: 'sql',
          engine: 'remote',
          storageMode: 'memory',
          openQueryCount: 1,
          sql: 'SELECT secret FROM prod_db',
        },
      },
      policy
    );
    expect((asDetail(remoteSql).workspace as { sql?: string })?.sql).toBeUndefined();

    const httpSafe = sanitizeWorkbenchTab(
      {
        id: 'http-1',
        title: 'HTTP',
        kind: 'http',
        language: 'http',
        unsaved: false,
        active: true,
        workspace: {
          kind: 'http',
          activeRequestName: 'Auth',
          method: 'POST',
          transport: 'http',
          urlTarget: 'https://user:pass@api.example.com/v1/login?api_key=leak#frag',
          headers: [{ name: 'Authorization', value: 'Bearer secret-hdr' }],
          body: '{"password":"leak"}',
          requestCount: 1,
          executing: false,
          lastResponse: { kind: 'client-error', status: 401, statusText: 'Unauthorized', sizeBytes: 42, durationMs: 30 },
        },
      },
      policy
    );
    expect(JSON.stringify(httpSafe)).not.toContain('user:pass');
    expect(JSON.stringify(httpSafe)).not.toContain('api_key=leak');
    expect(JSON.stringify(httpSafe)).not.toContain('secret-hdr');
    expect(JSON.stringify(httpSafe)).not.toContain('password');
    expect(asDetail(httpSafe).workspace).toMatchObject({
      kind: 'http',
      method: 'POST',
      urlTarget: 'https://api.example.com/v1/login',
      lastResponse: { status: 401 },
    });

    // SQL column expressions & local error messages are redacted; remote SQL omits errorMessage; HTTP urlTarget & errorMessage strip secrets/queries.
    const sqlLocalRedacted = sanitizeWorkbenchTab(
      {
        id: 'sql-3',
        title: 'SQL Local Err',
        kind: 'sql',
        language: 'sql',
        unsaved: false,
        active: false,
        workspace: {
          kind: 'sql',
          engine: 'local-duckdb',
          storageMode: 'memory',
          openQueryCount: 1,
          lastResponse: {
            status: 'error',
            durationMs: 5,
            rowCount: 0,
            columns: [{ name: "SELECT 'sk-live-0123456789abcdefghijklmnop'", type: 'VARCHAR' }],
            errorMessage: "Parser Error near CREATE SECRET s (TYPE S3, SECRET 'my-s3-secret-err')",
          },
        },
      },
      policy
    );
    expect(JSON.stringify(sqlLocalRedacted)).not.toContain('sk-live-0123456789');
    expect(JSON.stringify(sqlLocalRedacted)).not.toContain('my-s3-secret-err');
    expect(sqlLocalRedacted?.redactions).toBeGreaterThanOrEqual(2);

    const sqlRemoteErr = sanitizeWorkbenchTab(
      {
        id: 'sql-4',
        title: 'SQL Remote Err',
        kind: 'sql',
        language: 'sql',
        unsaved: false,
        active: false,
        workspace: {
          kind: 'sql',
          engine: 'remote',
          storageMode: 'memory',
          openQueryCount: 1,
          lastResponse: {
            status: 'error',
            durationMs: 5,
            rowCount: 0,
            errorMessage: 'DETAIL: Key (email)=(alice@corp.example) already exists',
          },
        },
      },
      policy
    );
    expect(JSON.stringify(sqlRemoteErr)).not.toContain('alice@corp.example');
    expect((asDetail(sqlRemoteErr).workspace as { lastResponse?: { errorMessage?: string } })?.lastResponse?.errorMessage).toBeUndefined();

    const httpRedacted = sanitizeWorkbenchTab(
      {
        id: 'http-2',
        title: 'Webhook',
        kind: 'http',
        language: 'http',
        unsaved: false,
        active: false,
        workspace: {
          kind: 'http',
          method: 'POST',
          transport: 'http',
          urlTarget: `https://api.example.com/hooks/sk-live-0123456789abcdefghijklmnop/${'a'.repeat(600)}`,
          requestCount: 1,
          executing: false,
          lastResponse: {
            kind: 'network-error',
            status: 0,
            statusText: '',
            sizeBytes: 0,
            durationMs: 10,
            errorMessage: 'fetch failed for https://user:pass@api.example.com/v1?api_key=leak',
          },
        },
      },
      policy
    );
    expect(JSON.stringify(httpRedacted)).not.toContain('sk-live-0123456789');
    expect(JSON.stringify(httpRedacted)).not.toContain('api_key=leak');
    expect(JSON.stringify(httpRedacted)).not.toContain('user:pass');
    expect(httpRedacted?.truncatedFields).toContain('workspace.urlTarget');
  });
});
