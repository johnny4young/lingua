/**
 * `ClientTransport` implementation over `wry`'s native WebView IPC bridge
 * (`window.ipc.postMessage` -> Rust host -> `window.__linguaDesktopReceive`).
 *
 * Uses pure JSON envelopes with lossless base64 tagging (`__linguaBytes`) for
 * `Uint8Array` payloads so binary IPC channels cross WebKit/WebView2 cleanly.
 */

import { createDesktopBridge, type ClientTransport } from './desktopBridge';
import type {
  IpcInvokeArgs,
  IpcInvokeChannel,
  IpcInvokeResult,
  IpcPushChannel,
  IpcPushPayload,
  IpcSendArgs,
  IpcSendChannel,
} from './ipcContract';

interface WryWireInvoke {
  readonly kind: 'invoke';
  readonly id: number;
  readonly channel: string;
  readonly args: unknown[];
}

interface WryWireSend {
  readonly kind: 'send';
  readonly channel: string;
  readonly args: unknown[];
}

export type WryHostMessage =
  | {
      readonly kind: 'response';
      readonly id: number;
      readonly ok: true;
      readonly value: unknown;
    }
  | {
      readonly kind: 'response';
      readonly id: number;
      readonly ok: false;
      readonly error: string;
    }
  | {
      readonly kind: 'push';
      readonly channel: string;
      readonly payload: unknown;
    };

const BYTES_TAG = '__linguaBytes';

function bytesToBase64(bytes: Uint8Array): string {
  let binary = '';
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
  }
  return btoa(binary);
}

function base64ToBytes(encoded: string): Uint8Array {
  const binary = atob(encoded);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    out[i] = binary.charCodeAt(i);
  }
  return out;
}

export function encodeWireValue(value: unknown): unknown {
  if (value instanceof Uint8Array) {
    return { [BYTES_TAG]: bytesToBase64(value) };
  }
  if (Array.isArray(value)) {
    return value.map(encodeWireValue);
  }
  if (value !== null && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) {
      if (v !== undefined) {
        Object.defineProperty(out, k, {
          value: encodeWireValue(v),
          enumerable: true,
          writable: true,
          configurable: true,
        });
      }
    }
    return out;
  }
  return value;
}

export function decodeWireValue(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(decodeWireValue);
  }
  if (value !== null && typeof value === 'object') {
    const keys = Object.keys(value);
    if (
      keys.length === 1 &&
      keys[0] === BYTES_TAG &&
      typeof (value as Record<string, unknown>)[BYTES_TAG] === 'string'
    ) {
      return base64ToBytes((value as Record<string, string>)[BYTES_TAG]!);
    }
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) {
      Object.defineProperty(out, k, {
        value: decodeWireValue(v),
        enumerable: true,
        writable: true,
        configurable: true,
      });
    }
    return out;
  }
  return value;
}

export interface WryTransportHandle {
  readonly transport: ClientTransport;
  readonly receive: (message: WryHostMessage) => void;
}

export function createWryDesktopTransport(
  postMessage: (serialized: string) => void
): WryTransportHandle {
  let nextId = 1;
  const pending = new Map<
    number,
    { resolve: (value: unknown) => void; reject: (error: Error) => void }
  >();
  const listeners = new Map<string, Set<(payload: unknown) => void>>();

  const transport: ClientTransport = {
    invoke<C extends IpcInvokeChannel>(
      channel: C,
      ...args: IpcInvokeArgs<C>
    ): Promise<IpcInvokeResult<C>> {
      const id = nextId++;
      const frame: WryWireInvoke = {
        kind: 'invoke',
        id,
        channel,
        args: args.map(encodeWireValue),
      };
      return new Promise<IpcInvokeResult<C>>((resolve, reject) => {
        pending.set(id, {
          resolve: (value) => resolve(value as IpcInvokeResult<C>),
          reject,
        });
        try {
          postMessage(JSON.stringify(frame));
        } catch (error) {
          pending.delete(id);
          reject(error instanceof Error ? error : new Error(String(error)));
        }
      });
    },

    send<C extends IpcSendChannel>(channel: C, ...args: IpcSendArgs<C>): void {
      const frame: WryWireSend = {
        kind: 'send',
        channel,
        args: args.map(encodeWireValue),
      };
      postMessage(JSON.stringify(frame));
    },

    on<C extends IpcPushChannel>(
      channel: C,
      callback: (payload: IpcPushPayload<C>) => void
    ): () => void {
      let bucket = listeners.get(channel);
      if (!bucket) {
        bucket = new Set();
        listeners.set(channel, bucket);
      }
      const wrapped = (payload: unknown): void => callback(payload as IpcPushPayload<C>);
      bucket.add(wrapped);
      return () => {
        bucket?.delete(wrapped);
        if (bucket && bucket.size === 0) {
          listeners.delete(channel);
        }
      };
    },
  };

  function receive(message: WryHostMessage): void {
    if (message.kind === 'response') {
      const entry = pending.get(message.id);
      if (!entry) return;
      pending.delete(message.id);
      if (message.ok) {
        let decoded: unknown;
        try {
          decoded = decodeWireValue(message.value);
        } catch (error) {
          entry.reject(error instanceof Error ? error : new Error(String(error)));
          return;
        }
        entry.resolve(decoded);
      } else {
        entry.reject(new Error(message.error));
      }
      return;
    }

    if (message.kind === 'push') {
      const bucket = listeners.get(message.channel);
      if (!bucket) return;
      let decoded: unknown;
      try {
        decoded = decodeWireValue(message.payload);
      } catch {
        return;
      }
      for (const listener of [...bucket]) {
        try {
          listener(decoded);
        } catch {
          // Isolate push listener errors so sibling listeners still receive updates.
        }
      }
    }
  }

  return { transport, receive };
}

const ALLOWED_DESKTOP_ORIGINS = new Set(['app://lingua', 'http://app.localhost']);

export function isAllowedWryDesktopOrigin(origin: string | undefined): boolean {
  return typeof origin === 'string' && ALLOWED_DESKTOP_ORIGINS.has(origin.toLowerCase());
}

export interface WryWindowLike {
  location?: { readonly origin?: string };
  ipc?: { postMessage: (message: string) => void };
  __linguaDesktopBootstrap?: {
    platform?: string;
    desktopSmokeEnabled?: boolean;
  };
  __linguaDesktopReceive?: (message: WryHostMessage) => void;
  lingua?: ReturnType<typeof createDesktopBridge>;
}

export function installWryDesktopBridge(
  target: WryWindowLike,
  options?: { platform?: string; desktopSmokeEnabled?: boolean }
): WryTransportHandle | null {
  if (target.location?.origin !== undefined && !isAllowedWryDesktopOrigin(target.location.origin)) {
    return null;
  }

  const postMessage = (serialized: string): void => {
    if (!target.ipc || typeof target.ipc.postMessage !== 'function') {
      throw new Error('Wry native IPC bridge (window.ipc.postMessage) is unavailable');
    }
    target.ipc.postMessage(serialized);
  };

  const handle = createWryDesktopTransport(postMessage);
  const bootstrap = target.__linguaDesktopBootstrap;
  const platform = options?.platform ?? bootstrap?.platform ?? 'darwin';
  const desktopSmokeEnabled =
    options?.desktopSmokeEnabled ?? bootstrap?.desktopSmokeEnabled ?? false;

  target.__linguaDesktopReceive = handle.receive;
  target.lingua = createDesktopBridge({
    transport: handle.transport,
    platform,
    desktopSmokeEnabled,
  });
  return handle;
}
