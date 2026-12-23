import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { IRange } from 'monaco-editor';
import i18next from 'i18next';
import { applyPasteIntent, type ApplyPasteContext } from '@/clipboard/applyPasteIntent';
import { initI18n } from '@/i18n';
import { useUIStore } from '@/stores/uiStore';
import { FIXTURE_MINIMAL_JS } from '../../shared/runCapsule.fixtures';
import { SHARED_CURL_PARITY_CASES } from '../../__fixtures__/curlCases';
import { _resetCommandBusForTesting, subscribeCommand } from '@/stores/commandBus';

/**
 * Locks the impure router's delegation: each intent kind routes to the
 * right existing importer and (for content imports) strips the literal paste.
 * Delegates + stores are mocked via their aliases; the real `parseRunCapsule` /
 * `parseCurlCommand` run on real fixtures so detection and routing agree.
 */
const spies = vi.hoisted(() => ({
  tabs: [] as unknown[],
  addTab: vi.fn(),
  createRequest: vi.fn(),
  storage: { full: false },
  setPendingCapsule: vi.fn(),
  openHttp: vi.fn(),
  openUtilities: vi.fn(),
  setPendingUtilityInput: vi.fn(),
  decodeShareFragment: vi.fn(),
}));

vi.mock('@/stores/editorStore', () => ({
  useEditorStore: { getState: () => ({ tabs: spies.tabs, addTab: spies.addTab }) },
}));
vi.mock('@/stores/workspaceToolStore', () => ({
  useWorkspaceToolStore: {
    getState: () => ({
      createRequest: (request: unknown) => {
        spies.createRequest(request);
        if (spies.storage.full) return;
        localStorage.setItem('http-requests', JSON.stringify(request));
      },
    }),
    persist: { getOptions: () => ({ name: 'http-requests' }) },
  },
}));
vi.mock('@/clipboard/pendingCapsuleImport', () => ({
  setPendingCapsuleImportSource: spies.setPendingCapsule,
}));
vi.mock('@/runtime/openWorkspaceTab', () => ({
  openHttpWorkspaceTab: spies.openHttp,
  openUtilitiesWorkspaceTab: spies.openUtilities,
}));
vi.mock('@/stores/utilityWorkspaceStore', () => ({
  useUtilityWorkspaceStore: {
    getState: () => ({ setPendingUtilityInput: spies.setPendingUtilityInput }),
  },
}));
vi.mock('@/stores/editorTabUtils', () => ({
  createDefaultTab: (language = 'javascript') => ({
    id: 't',
    name: 'x',
    language,
    content: '',
    isDirty: false,
  }),
}));
vi.mock('#src/shared/sharePayload', async importOriginal => {
  const actual = await importOriginal<typeof import('#src/shared/sharePayload')>();
  return { ...actual, decodeShareFragment: spies.decodeShareFragment };
});

function makeCtx(currentText = 'paste'): {
  ctx: ApplyPasteContext;
  pushEditOperations: ReturnType<typeof vi.fn>;
} {
  const pushEditOperations = vi.fn();
  const pastedRange: IRange = {
    startLineNumber: 1,
    startColumn: 1,
    endLineNumber: 1,
    endColumn: 5,
  };
  return {
    ctx: {
      model: { getValueInRange: () => currentText, pushEditOperations },
      pastedRange,
      pastedText: 'paste',
    },
    pushEditOperations,
  };
}

beforeEach(() => {
  spies.tabs.length = 0;
  spies.addTab.mockImplementation((tab: unknown) => spies.tabs.push(tab));
  spies.decodeShareFragment.mockResolvedValue({
    ok: true,
    payload: {
      tab: { language: 'javascript', name: 'shared.js' },
      source: { content: 'shared()' },
      modes: {},
      input: {},
    },
  });
});

afterEach(() => {
  _resetCommandBusForTesting();
  useUIStore.setState({ statusNotice: null, statusNoticeQueue: [] });
  vi.clearAllMocks();
});

describe('applyPasteIntent', () => {
  it('routes a share-link: decode + addTab + strips the paste', async () => {
    const { ctx, pushEditOperations } = makeCtx();
    const ok = await applyPasteIntent({ kind: 'share-link', fragment: 'share=v1.abc' }, ctx);
    expect(ok).toBe(true);
    expect(spies.decodeShareFragment).toHaveBeenCalledWith('share=v1.abc');
    expect(spies.addTab).toHaveBeenCalledWith(expect.objectContaining({ content: 'shared()' }));
    expect(pushEditOperations).toHaveBeenCalledTimes(1);
  });

  it('leaves the paste in place when the share link fails to decode', async () => {
    spies.decodeShareFragment.mockResolvedValueOnce({ ok: false, reason: 'invalid-base64' });
    const { ctx, pushEditOperations } = makeCtx();
    const ok = await applyPasteIntent({ kind: 'share-link', fragment: 'share=v1.bad' }, ctx);
    expect(ok).toBe(false);
    expect(spies.addTab).not.toHaveBeenCalled();
    expect(pushEditOperations).not.toHaveBeenCalled();
  });

  it('routes a capsule: stashes the source + opens the confirm-first overlay + strips the paste', async () => {
    const listener = vi.fn();
    const unsubscribe = subscribeCommand('capsule.openImport', listener);
    const { ctx, pushEditOperations } = makeCtx();
    const source = JSON.stringify(FIXTURE_MINIMAL_JS);
    const ok = await applyPasteIntent({ kind: 'capsule', source }, ctx);
    expect(ok).toBe(true);
    expect(spies.setPendingCapsule).toHaveBeenCalledWith(source);
    expect(listener).toHaveBeenCalledOnce();
    expect(pushEditOperations).toHaveBeenCalledTimes(1);
    unsubscribe();
  });

  it('routes a cURL: createRequest with method/url + opens the HTTP workspace', async () => {
    const { ctx, pushEditOperations } = makeCtx();
    const ok = await applyPasteIntent(
      {
        kind: 'curl',
        source:
          "curl -X POST https://api.example.com/v1/users -H 'Content-Type: application/json' -d '{\"a\":1}'",
      },
      ctx
    );
    expect(ok).toBe(true);
    expect(spies.createRequest).toHaveBeenCalledWith(
      expect.objectContaining({ method: 'POST', url: 'https://api.example.com/v1/users' })
    );
    expect(spies.openHttp).toHaveBeenCalledWith();
    expect(spies.createRequest.mock.invocationCallOrder[0]!).toBeLessThan(
      spies.openHttp.mock.invocationCallOrder[0]!
    );
    expect(pushEditOperations).toHaveBeenCalledTimes(1);
  });

  it('does not strip the editor when the original pasted range changed before import', async () => {
    const { ctx, pushEditOperations } = makeCtx('user kept typing');
    const ok = await applyPasteIntent(
      {
        kind: 'curl',
        source:
          "curl -X POST https://api.example.com/v1/users -H 'Content-Type: application/json' -d '{\"a\":1}'",
      },
      ctx
    );
    expect(ok).toBe(true);
    expect(spies.createRequest).toHaveBeenCalledWith(
      expect.objectContaining({ method: 'POST', url: 'https://api.example.com/v1/users' })
    );
    expect(pushEditOperations).not.toHaveBeenCalled();
  });

  it('routes a stack-trace via the file.open command and leaves the paste', async () => {
    const listener = vi.fn();
    const unsubscribe = subscribeCommand('file.open', listener);
    const { ctx, pushEditOperations } = makeCtx();
    const ok = await applyPasteIntent(
      { kind: 'stack-trace', file: '/app/handler.js', line: 42, column: 15 },
      ctx
    );
    expect(ok).toBe(true);
    expect(listener).toHaveBeenCalledWith(
      expect.objectContaining({ file: '/app/handler.js', line: 42, column: 15 }),
      expect.any(Object)
    );
    expect(pushEditOperations).not.toHaveBeenCalled();
    unsubscribe();
  });

  it('routes a large-json into a new json tab + strips the paste', async () => {
    const { ctx, pushEditOperations } = makeCtx();
    const ok = await applyPasteIntent({ kind: 'large-json', source: '{"rows":[]}' }, ctx);
    expect(ok).toBe(true);
    expect(spies.addTab).toHaveBeenCalledWith(
      expect.objectContaining({ language: 'json', content: '{"rows":[]}' })
    );
    expect(pushEditOperations).toHaveBeenCalledTimes(1);
  });

  it('keeps the large-json paste when the plan refuses the json tab', async () => {
    spies.addTab.mockImplementation(() => undefined);
    const { ctx, pushEditOperations } = makeCtx();
    expect(await applyPasteIntent({ kind: 'large-json', source: '{"rows":[]}' }, ctx)).toBe(true);
    expect(pushEditOperations).not.toHaveBeenCalled();
  });

  it('routes a utility suggestion: seed first, then open, then strip', async () => {
    const { ctx, pushEditOperations } = makeCtx();
    const ok = await applyPasteIntent(
      { kind: 'utility', utilityId: 'jwt', source: 'aaa.bbb.ccc' },
      ctx
    );
    expect(ok).toBe(true);
    expect(spies.setPendingUtilityInput).toHaveBeenCalledWith({
      utilityId: 'jwt',
      input: 'aaa.bbb.ccc',
    });
    expect(spies.openUtilities).toHaveBeenCalledWith('jwt');
    // The seed must land BEFORE the workspace opens, so a fresh panel
    // mount already finds it.
    expect(spies.setPendingUtilityInput.mock.invocationCallOrder[0]!).toBeLessThan(
      spies.openUtilities.mock.invocationCallOrder[0]!
    );
    expect(pushEditOperations).toHaveBeenCalledTimes(1);
  });

  it.each(SHARED_CURL_PARITY_CASES)('cURL parity: $label', async (testCase) => {
    const { ctx } = makeCtx();
    const ok = await applyPasteIntent({ kind: 'curl', source: testCase.input }, ctx);
    expect(ok).toBe(true);
    const created = spies.createRequest.mock.calls[0]?.[0] as {
      method: string;
      url: string;
      headers: Array<{ name: string; value: string }>;
      body?: { kind: string; content?: string };
    };
    expect(created.url).toBe(testCase.expectedUrl);
    expect(created.method).toBe(testCase.expectedMethod);
    expect(created.body?.kind === 'none' ? null : (created.body?.content ?? null)).toBe(
      testCase.expectedBody
    );
    if (testCase.expectedHttpContentType) {
      expect(
        created.headers.find((h) => h.name.toLowerCase() === 'content-type')?.value
      ).toBe(testCase.expectedHttpContentType);
    }
    if (testCase.expectedUserAgent) {
      expect(
        created.headers.find((h) => h.name.toLowerCase() === 'user-agent')?.value
      ).toBe(testCase.expectedUserAgent);
    }
    if (testCase.expectedDroppedFlags && testCase.expectedDroppedFlags.length > 0) {
      const notice = useUIStore.getState().statusNotice;
      expect(notice?.messageKey).toBe('httpWorkspace.curlImport.droppedFlagsNotice');
      for (const flag of testCase.expectedDroppedFlags) {
        expect(String(notice?.values?.flags ?? '')).toContain(flag);
      }
    } else {
      expect(useUIStore.getState().statusNotice).toBeNull();
    }
  });

  it('validates non-standard -X methods against HTTP_METHODS and accepts >50 KB cURL', async () => {
    const { ctx } = makeCtx();
    const okPropfind = await applyPasteIntent(
      { kind: 'curl', source: 'curl -X PROPFIND https://api.example.com/dav' },
      ctx
    );
    expect(okPropfind).toBe(true);
    expect(spies.createRequest).toHaveBeenLastCalledWith(
      expect.objectContaining({ method: 'GET', url: 'https://api.example.com/dav' })
    );

    const bigBody = 'y'.repeat(60 * 1024);
    const okLarge = await applyPasteIntent(
      { kind: 'curl', source: `curl -d '${bigBody}' https://api.example.com/large` },
      ctx
    );
    expect(okLarge).toBe(true);
    expect(spies.createRequest).toHaveBeenLastCalledWith(
      expect.objectContaining({
        method: 'POST',
        body: { kind: 'text', content: bigBody },
      })
    );
  });

  it('keeps the pasted text when storage did not take the request', async () => {
    spies.storage.full = true;
    const { ctx, pushEditOperations } = makeCtx();
    const ok = await applyPasteIntent({ kind: 'curl', source: 'curl https://a.b' }, ctx);
    spies.storage.full = false;
    expect(ok).toBe(true);
    expect(spies.createRequest).toHaveBeenCalledTimes(1);
    expect(pushEditOperations).not.toHaveBeenCalled();
  });

  it.each([
    ['comes from a file', 'curl -d @body.json https://api.example.com/items'],
    ['is over the stored-request cap', `curl -d '${'x'.repeat(1_048_577)}' https://a.b`],
  ])('leaves the pasted text alone when the body %s', async (_label, source) => {
    const { ctx, pushEditOperations } = makeCtx();
    const ok = await applyPasteIntent(
      { kind: 'curl', source },
      ctx
    );
    expect(ok).toBe(false);
    expect(spies.createRequest).not.toHaveBeenCalled();
    expect(pushEditOperations).not.toHaveBeenCalled();
  });

  it.each([
    {
      label: '-u basic auth',
      source: 'curl -u user:pass https://api.example.com',
      expectedFlag: '-u',
      secret: 'user:pass',
    },
    {
      label: '-b cookie',
      source: 'curl -b a=1 https://api.example.com',
      expectedFlag: '-b',
      secret: 'a=1',
    },
    {
      label: '--oauth2-bearer=SECRET',
      source: 'curl --oauth2-bearer=SECRET https://api.example.com',
      expectedFlag: '--oauth2-bearer',
      secret: 'SECRET',
    },
  ])(
    'emits translated dropped-flag notice without leaking values for $label (EN & ES)',
    async ({ source, expectedFlag, secret }) => {
      initI18n('en');
      const { ctx } = makeCtx();
      const ok = await applyPasteIntent({ kind: 'curl', source }, ctx);
      expect(ok).toBe(true);
      const notice = useUIStore.getState().statusNotice;
      expect(notice).toMatchObject({
        tone: 'warning',
        messageKey: 'httpWorkspace.curlImport.droppedFlagsNotice',
      });
      const flags = String(notice?.values?.flags ?? '');
      expect(flags).toContain(expectedFlag);
      expect(flags).not.toContain(secret);

      for (const locale of ['en', 'es'] as const) {
        await i18next.changeLanguage(locale);
        const rendered = i18next.t(notice!.messageKey, notice!.values);
        expect(rendered).toContain(expectedFlag);
        expect(rendered).not.toContain(secret);
        expect(rendered).not.toBe(notice!.messageKey);
      }
      await i18next.changeLanguage('en');
    }
  );
});
