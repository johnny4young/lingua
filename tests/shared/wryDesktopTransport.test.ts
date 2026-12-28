import { describe, expect, it, vi } from 'vitest';

import {
  createWryDesktopTransport,
  decodeWireValue,
  encodeWireValue,
  installWryDesktopBridge,
  type WryHostMessage,
  type WryWindowLike,
} from '../../src/shared/wryDesktopTransport';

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
});
