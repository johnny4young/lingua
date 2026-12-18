/**
 * Non-reactive bounded output streams keyed by project terminal tab id.
 *
 * PTY chunks arrive at high frequency during builds or test runs. Keeping them
 * outside Zustand avoids cloning chunk arrays and re-rendering React on every
 * IPC event while isolating replay snapshots across up to 4 concurrent sessions.
 */

export const MAX_TERMINAL_BUFFER_CHARS = 2 * 1024 * 1024;
export const MAX_TERMINAL_BUFFER_CHUNKS = 4_096;
export const DEFAULT_TERMINAL_STREAM_KEY = 'default';

interface StreamSubscriber {
  readonly onData: (data: string) => void;
  readonly onClear?: () => void;
}

interface SessionStream {
  chunks: string[];
  head: number;
  bufferChars: number;
  readonly subscribers: Set<StreamSubscriber>;
}

const streams = new Map<string, SessionStream>();

function createEmptyStream(): SessionStream {
  return {
    chunks: [],
    head: 0,
    bufferChars: 0,
    subscribers: new Set<StreamSubscriber>(),
  };
}

function getOrCreateStream(key: string): SessionStream {
  let stream = streams.get(key);
  if (!stream) {
    stream = createEmptyStream();
    streams.set(key, stream);
  }
  return stream;
}

function compactIfNeeded(stream: SessionStream): void {
  if (stream.head >= 256 && stream.head * 2 >= stream.chunks.length) {
    stream.chunks = stream.chunks.slice(stream.head);
    stream.head = 0;
  }
}

export const projectTerminalStream = {
  append(data: string, key = DEFAULT_TERMINAL_STREAM_KEY): void {
    if (data.length === 0) return;
    const stream = getOrCreateStream(key);
    const clipped =
      data.length > MAX_TERMINAL_BUFFER_CHARS
        ? data.slice(-MAX_TERMINAL_BUFFER_CHARS)
        : data;
    stream.chunks.push(clipped);
    stream.bufferChars += clipped.length;

    while (
      stream.chunks.length - stream.head > 1 &&
      (stream.chunks.length - stream.head > MAX_TERMINAL_BUFFER_CHUNKS ||
        stream.bufferChars > MAX_TERMINAL_BUFFER_CHARS)
    ) {
      const removed = stream.chunks[stream.head]!;
      stream.chunks[stream.head] = '';
      stream.head += 1;
      stream.bufferChars -= removed.length;
    }
    if (stream.bufferChars < 0) stream.bufferChars = 0;
    compactIfNeeded(stream);

    for (const subscriber of stream.subscribers) {
      subscriber.onData(clipped);
    }
  },

  readSnapshot(key = DEFAULT_TERMINAL_STREAM_KEY): string {
    const stream = streams.get(key);
    if (!stream) return '';
    const count = stream.chunks.length - stream.head;
    if (count <= 0) return '';
    if (count === 1) return stream.chunks[stream.head]!;
    return (stream.head === 0 ? stream.chunks : stream.chunks.slice(stream.head)).join('');
  },

  getBufferedCharCount(key = DEFAULT_TERMINAL_STREAM_KEY): number {
    return streams.get(key)?.bufferChars ?? 0;
  },

  hasSubscribers(key = DEFAULT_TERMINAL_STREAM_KEY): boolean {
    return (streams.get(key)?.subscribers.size ?? 0) > 0;
  },

  getBufferedChunkCount(key = DEFAULT_TERMINAL_STREAM_KEY): number {
    const stream = streams.get(key);
    return stream ? stream.chunks.length - stream.head : 0;
  },

  subscribe(
    onData: (data: string) => void,
    onClear?: () => void,
    key = DEFAULT_TERMINAL_STREAM_KEY
  ): () => void {
    const stream = getOrCreateStream(key);
    const entry: StreamSubscriber = onClear ? { onData, onClear } : { onData };
    stream.subscribers.add(entry);
    return () => {
      stream.subscribers.delete(entry);
      if (stream.subscribers.size === 0 && stream.chunks.length - stream.head <= 0) {
        streams.delete(key);
      }
    };
  },

  clear(key?: string): void {
    if (key === undefined) {
      for (const stream of streams.values()) {
        stream.chunks = [];
        stream.head = 0;
        stream.bufferChars = 0;
        for (const subscriber of stream.subscribers) {
          subscriber.onClear?.();
        }
      }
      for (const [streamKey, stream] of streams.entries()) {
        if (stream.subscribers.size === 0) streams.delete(streamKey);
      }
      return;
    }
    const stream = streams.get(key);
    if (!stream) return;
    stream.chunks = [];
    stream.head = 0;
    stream.bufferChars = 0;
    for (const subscriber of stream.subscribers) {
      subscriber.onClear?.();
    }
    if (stream.subscribers.size === 0) streams.delete(key);
  },

  dispose(key: string): void {
    const stream = streams.get(key);
    if (!stream) return;
    stream.chunks = [];
    stream.head = 0;
    stream.bufferChars = 0;
    for (const subscriber of stream.subscribers) {
      subscriber.onClear?.();
    }
    stream.subscribers.clear();
    streams.delete(key);
  },

  clearAll(): void {
    for (const stream of streams.values()) {
      stream.chunks = [];
      stream.head = 0;
      stream.bufferChars = 0;
      for (const subscriber of stream.subscribers) {
        subscriber.onClear?.();
      }
      stream.subscribers.clear();
    }
    streams.clear();
  },
};
