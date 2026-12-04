/**
 * Non-reactive bounded output stream for the active project terminal session.
 *
 * PTY chunks arrive at high frequency during builds or test runs. Keeping them
 * outside Zustand avoids cloning the chunk array and re-rendering React on
 * every IPC event while still retaining a bounded replay snapshot for early
 * startup output or remounts.
 */

export const MAX_TERMINAL_BUFFER_CHARS = 2 * 1024 * 1024;
export const MAX_TERMINAL_BUFFER_CHUNKS = 4_096;

interface StreamSubscriber {
  readonly onData: (data: string) => void;
  readonly onClear?: () => void;
}

let chunks: string[] = [];
let head = 0;
let bufferChars = 0;
const subscribers = new Set<StreamSubscriber>();

function compactIfNeeded(): void {
  if (head >= 256 && head * 2 >= chunks.length) {
    chunks = chunks.slice(head);
    head = 0;
  }
}

export const projectTerminalStream = {
  append(data: string): void {
    if (data.length === 0) return;
    const clipped =
      data.length > MAX_TERMINAL_BUFFER_CHARS
        ? data.slice(-MAX_TERMINAL_BUFFER_CHARS)
        : data;
    chunks.push(clipped);
    bufferChars += clipped.length;

    while (
      chunks.length - head > 1 &&
      (chunks.length - head > MAX_TERMINAL_BUFFER_CHUNKS ||
        bufferChars > MAX_TERMINAL_BUFFER_CHARS)
    ) {
      const removed = chunks[head]!;
      chunks[head] = '';
      head += 1;
      bufferChars -= removed.length;
    }
    if (bufferChars < 0) bufferChars = 0;
    compactIfNeeded();

    for (const subscriber of subscribers) {
      subscriber.onData(clipped);
    }
  },

  readSnapshot(): string {
    const count = chunks.length - head;
    if (count <= 0) return '';
    if (count === 1) return chunks[head]!;
    return (head === 0 ? chunks : chunks.slice(head)).join('');
  },

  getBufferedCharCount(): number {
    return bufferChars;
  },

  hasSubscribers(): boolean {
    return subscribers.size > 0;
  },

  getBufferedChunkCount(): number {
    return chunks.length - head;
  },

  subscribe(onData: (data: string) => void, onClear?: () => void): () => void {
    const entry: StreamSubscriber = onClear ? { onData, onClear } : { onData };
    subscribers.add(entry);
    return () => {
      subscribers.delete(entry);
    };
  },

  clear(): void {
    chunks = [];
    head = 0;
    bufferChars = 0;
    for (const subscriber of subscribers) {
      subscriber.onClear?.();
    }
  },
};
