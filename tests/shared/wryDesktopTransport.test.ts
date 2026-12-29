import { execFileSync } from 'node:child_process';
import path from 'node:path';

import { describe, expect, it, vi } from 'vitest';

import {
  createWryDesktopTransport,
  decodeWireValue,
  encodeWireValue,
  installWryDesktopBridge,
  isAllowedWryDesktopOrigin,
  type WryHostMessage,
  type WryWindowLike,
} from '../../src/shared/wryDesktopTransport';

const repoRoot = path.resolve(__dirname, '../..');

describe('wryDesktopTransport', () => {
  it('round-trips invoke responses, errors, fire-and-forget sends, and push subscriptions', async () => {
    const sent: string[] = [];
    const { transport, receive } = createWryDesktopTransport((msg) => sent.push(msg));

    const infoPromise = transport.invoke('app:get-info');
    expect(sent).toHaveLength(1);
    const frame = JSON.parse(sent[0]!) as { kind: string; id: number; channel: string; args: unknown[] };
    expect(frame).toEqual({ kind: 'invoke', id: 1, channel: 'app:get-info', args: [] });

    const response: WryHostMessage = {
      kind: 'response',
      id: 1,
      ok: true,
      value: { productName: 'Lingua', version: '2.8.0' },
    };
    receive(response);
    await expect(infoPromise).resolves.toEqual({ productName: 'Lingua', version: '2.8.0' });

    const failing = transport.invoke('app:open-external', 'https://example.com');
    receive({ kind: 'response', id: 2, ok: false, error: 'blocked by policy' });
    await expect(failing).rejects.toThrow('blocked by policy');

    transport.send('app:deep-link-renderer-ready');
    expect(JSON.parse(sent[2]!)).toEqual({
      kind: 'send',
      channel: 'app:deep-link-renderer-ready',
      args: [],
    });

    const received: unknown[] = [];
    const unsub = transport.on('updates:state-changed', (payload) => received.push(payload));
    receive({
      kind: 'push',
      channel: 'updates:state-changed',
      payload: { status: 'idle', supported: false, enabled: false, message: '' },
    });
    expect(received).toHaveLength(1);
    unsub();
    receive({
      kind: 'push',
      channel: 'updates:state-changed',
      payload: { status: 'available', supported: true, enabled: true, message: '' },
    });
    expect(received).toHaveLength(1);
  });

  it('losslessly encodes and decodes nested Uint8Array payloads across JSON wire frames', () => {
    const sample = new Uint8Array([0, 1, 2, 127, 128, 254, 255]);
    const encoded = encodeWireValue({ name: 'test.zip', bytes: sample, list: [sample] });
    const wire = JSON.parse(JSON.stringify(encoded)) as unknown;
    const decoded = decodeWireValue(wire) as { name: string; bytes: Uint8Array; list: Uint8Array[] };

    expect(decoded.name).toBe('test.zip');
    expect(decoded.bytes).toBeInstanceOf(Uint8Array);
    expect(Array.from(decoded.bytes)).toEqual(Array.from(sample));
    expect(Array.from(decoded.list[0]!)).toEqual(Array.from(sample));
  });

  it('installs the full window.lingua bridge onto a Wry webview target', async () => {
    const postMessage = vi.fn();
    const fakeWindow: WryWindowLike = {
      ipc: { postMessage },
      __linguaDesktopBootstrap: { platform: 'darwin', desktopSmokeEnabled: true },
    };

    installWryDesktopBridge(fakeWindow);
    expect(fakeWindow.lingua).toBeDefined();
    expect(fakeWindow.lingua?.platform).toBe('darwin');
    expect(fakeWindow.lingua?.desktopSmoke.enabled).toBe(true);
    expect(typeof fakeWindow.lingua?.getAppInfo).toBe('function');
    expect(typeof fakeWindow.lingua?.fs.readdir).toBe('function');
    expect(typeof fakeWindow.lingua?.db.catalog).toBe('function');
    expect(typeof fakeWindow.lingua?.lsp.rust.start).toBe('function');

    const pending = fakeWindow.lingua!.env.snapshot();
    expect(postMessage).toHaveBeenCalledTimes(1);
    const req = JSON.parse(postMessage.mock.calls[0]![0] as string) as { id: number; channel: string };
    expect(req.channel).toBe('env:snapshot');

    fakeWindow.__linguaDesktopReceive!({ kind: 'response', id: req.id, ok: true, value: {} });
    await expect(pending).resolves.toEqual({});
  });

  it('rejects invoke promises instead of hanging on malformed __linguaBytes payloads and preserves __proto__ as an own property', async () => {
    const { transport, receive } = createWryDesktopTransport(() => {});

    const badBytesPromise = transport.invoke('app:get-info');
    receive({ kind: 'response', id: 1, ok: true, value: { __linguaBytes: '!!!not-base64!!!' } });
    await expect(badBytesPromise).rejects.toThrow();

    const parsedProto = JSON.parse('{"__proto__":{"polluted":true},"safe":1}') as unknown;
    const decoded = decodeWireValue(parsedProto) as Record<string, unknown>;
    expect(Object.getPrototypeOf(decoded)).toBe(Object.prototype);
    expect(Object.prototype.hasOwnProperty.call(decoded, '__proto__')).toBe(true);
    expect((decoded as { polluted?: unknown }).polluted).toBeUndefined();

    const encoded = encodeWireValue(parsedProto) as Record<string, unknown>;
    expect(Object.getPrototypeOf(encoded)).toBe(Object.prototype);
    expect(Object.prototype.hasOwnProperty.call(encoded, '__proto__')).toBe(true);

    const large = new Uint8Array(40_000);
    for (let i = 0; i < large.length; i += 1) large[i] = i & 0xff;
    const roundTripped = decodeWireValue(
      JSON.parse(JSON.stringify(encodeWireValue({ empty: new Uint8Array(0), large })))
    ) as { empty: Uint8Array; large: Uint8Array };
    expect(roundTripped.empty.length).toBe(0);
    expect(roundTripped.large.length).toBe(large.length);
    expect(roundTripped.large[39_999]).toBe(large[39_999]);
  });

  it('isolates throwing push listeners and rejects bridge installation on untrusted origins', () => {
    const { transport, receive } = createWryDesktopTransport(() => {});
    const seen: unknown[] = [];
    transport.on('updates:state-changed', () => {
      throw new Error('listener boom');
    });
    transport.on('updates:state-changed', (payload) => seen.push(payload));

    receive({
      kind: 'push',
      channel: 'updates:state-changed',
      payload: { status: 'idle', supported: false, enabled: false, message: '' },
    });
    expect(seen).toHaveLength(1);

    expect(isAllowedWryDesktopOrigin('app://lingua')).toBe(true);
    expect(isAllowedWryDesktopOrigin('http://app.localhost')).toBe(true);
    expect(isAllowedWryDesktopOrigin('https://evil.example')).toBe(false);

    const untrustedWindow: WryWindowLike = {
      location: { origin: 'https://evil.example' },
      ipc: { postMessage: vi.fn() },
    };
    expect(installWryDesktopBridge(untrustedWindow)).toBeNull();
    expect(untrustedWindow.lingua).toBeUndefined();
  });

  it('keeps rust/desktop/src/wry-bridge.js in sync with the TypeScript bridge sources', () => {
    expect(() =>
      execFileSync(
        process.execPath,
        [path.join(repoRoot, 'scripts/build-rust-desktop-bridge.mjs'), '--check'],
        { cwd: repoRoot, stdio: 'pipe' }
      )
    ).not.toThrow();
  });
});
