/**
 * Bounded per-leaf structured clone fallback for JS worker results when
 * `structuredClone` throws `DataCloneError` (e.g. a sibling function or class).
 */

const DROP_LEAF = Symbol('drop-leaf');
const ABORT_VALUE = Symbol('abort-value');
const MAX_STRUCTURED_FALLBACK_DEPTH = 64;
const MAX_STRUCTURED_FALLBACK_NODES = 100_000;

function isPlainObject(value: object): boolean {
  try {
    const proto = Object.getPrototypeOf(value);
    return proto === null || proto === Object.prototype;
  } catch {
    return false;
  }
}

function setSafeOwnProperty(target: Record<string, unknown>, key: string, value: unknown): void {
  if (key === '__proto__') {
    Object.defineProperty(target, key, {
      value,
      enumerable: true,
      writable: true,
      configurable: true,
    });
  } else {
    target[key] = value;
  }
}

function cloneStandardTypedArray(
  value: ArrayBufferView,
  state: { nodes: number }
): ArrayBufferView | typeof DROP_LEAF | typeof ABORT_VALUE {
  try {
    const typed =
      value instanceof Uint8Array ||
      value instanceof Int8Array ||
      value instanceof Uint8ClampedArray ||
      value instanceof Uint16Array ||
      value instanceof Int16Array ||
      value instanceof Uint32Array ||
      value instanceof Int32Array ||
      value instanceof Float32Array ||
      value instanceof Float64Array ||
      value instanceof BigInt64Array ||
      value instanceof BigUint64Array
        ? value
        : null;
    if (typed === null) return DROP_LEAF;
    const len = typed.length;
    if (len > MAX_STRUCTURED_FALLBACK_NODES - state.nodes) return ABORT_VALUE;
    state.nodes += len;
    if (typed instanceof Uint8Array) return new Uint8Array(typed);
    if (typed instanceof Int8Array) return new Int8Array(typed);
    if (typed instanceof Uint8ClampedArray) return new Uint8ClampedArray(typed);
    if (typed instanceof Uint16Array) return new Uint16Array(typed);
    if (typed instanceof Int16Array) return new Int16Array(typed);
    if (typed instanceof Uint32Array) return new Uint32Array(typed);
    if (typed instanceof Int32Array) return new Int32Array(typed);
    if (typed instanceof Float32Array) return new Float32Array(typed);
    if (typed instanceof Float64Array) return new Float64Array(typed);
    if (typed instanceof BigInt64Array) return new BigInt64Array(typed);
    return new BigUint64Array(typed);
  } catch {
    return DROP_LEAF;
  }
}

function cloneStructuredFallback(
  value: unknown,
  depth: number,
  state: { seen: WeakSet<object>; nodes: number }
): unknown {
  state.nodes += 1;
  if (state.nodes > MAX_STRUCTURED_FALLBACK_NODES) return ABORT_VALUE;

  if (value === null || value === undefined) return value;
  const kind = typeof value;
  if (kind === 'string' || kind === 'boolean' || kind === 'number' || kind === 'bigint') {
    return value;
  }
  if (kind !== 'object') return DROP_LEAF;
  if (depth > MAX_STRUCTURED_FALLBACK_DEPTH) return ABORT_VALUE;

  const obj = value as object;
  if (obj instanceof Date) {
    try {
      return new Date(obj.getTime());
    } catch {
      return DROP_LEAF;
    }
  }
  if (obj instanceof RegExp) {
    try {
      return new RegExp(obj.source, obj.flags);
    } catch {
      return DROP_LEAF;
    }
  }
  if (obj instanceof ArrayBuffer) {
    try {
      const len = obj.byteLength;
      if (len > MAX_STRUCTURED_FALLBACK_NODES - state.nodes) return ABORT_VALUE;
      state.nodes += len;
      return obj.slice(0);
    } catch {
      return DROP_LEAF;
    }
  }
  if (ArrayBuffer.isView(obj)) {
    return cloneStandardTypedArray(obj, state);
  }

  if (state.seen.has(obj)) return ABORT_VALUE;
  state.seen.add(obj);
  try {
    if (Array.isArray(obj)) {
      let len: number;
      try {
        len = obj.length;
      } catch {
        return DROP_LEAF;
      }
      if (len > MAX_STRUCTURED_FALLBACK_NODES - state.nodes) return ABORT_VALUE;
      const out: unknown[] = new Array(len);
      for (let i = 0; i < len; i += 1) {
        let item: unknown;
        try {
          item = obj[i];
        } catch {
          return ABORT_VALUE;
        }
        const next = cloneStructuredFallback(item, depth + 1, state);
        // Abort whole array on uncloneable elements instead of shifting indices.
        if (next === ABORT_VALUE || next === DROP_LEAF) return ABORT_VALUE;
        out[i] = next;
      }
      return out;
    }
    if (obj instanceof Map) {
      let size: number;
      let entries: IterableIterator<[unknown, unknown]>;
      try {
        size = obj.size;
        if (size > MAX_STRUCTURED_FALLBACK_NODES - state.nodes) return ABORT_VALUE;
        entries = obj.entries();
      } catch {
        return DROP_LEAF;
      }
      const out = new Map<unknown, unknown>();
      for (const [k, v] of entries) {
        const nextKey = cloneStructuredFallback(k, depth + 1, state);
        if (nextKey === ABORT_VALUE) return ABORT_VALUE;
        if (nextKey === DROP_LEAF) continue;
        const nextVal = cloneStructuredFallback(v, depth + 1, state);
        if (nextVal === ABORT_VALUE) return ABORT_VALUE;
        if (nextVal === DROP_LEAF) continue;
        out.set(nextKey, nextVal);
      }
      return out;
    }
    if (obj instanceof Set) {
      let size: number;
      let values: IterableIterator<unknown>;
      try {
        size = obj.size;
        if (size > MAX_STRUCTURED_FALLBACK_NODES - state.nodes) return ABORT_VALUE;
        values = obj.values();
      } catch {
        return DROP_LEAF;
      }
      const out = new Set<unknown>();
      for (const item of values) {
        const next = cloneStructuredFallback(item, depth + 1, state);
        if (next === ABORT_VALUE) return ABORT_VALUE;
        if (next !== DROP_LEAF) out.add(next);
      }
      return out;
    }
    if (!isPlainObject(obj)) return DROP_LEAF;

    let keys: string[];
    try {
      keys = Object.keys(obj);
    } catch {
      return DROP_LEAF;
    }
    if (keys.length > MAX_STRUCTURED_FALLBACK_NODES - state.nodes) return ABORT_VALUE;
    const out: Record<string, unknown> = {};
    for (const key of keys) {
      let item: unknown;
      try {
        item = (obj as Record<string, unknown>)[key];
      } catch {
        // Drop the whole object when a getter throws instead of emitting a partial shape.
        return ABORT_VALUE;
      }
      const next = cloneStructuredFallback(item, depth + 1, state);
      if (next === ABORT_VALUE) return ABORT_VALUE;
      if (next === DROP_LEAF) continue;
      setSafeOwnProperty(out, key, next);
    }
    return out;
  } finally {
    state.seen.delete(obj);
  }
}

/**
 * Isolate cycle tracking and node budgets per top-level property (and per
 * `sessionDelta` entry) so one oversized or cyclic user binding cannot starve
 * control metadata or sibling bindings.
 */
function clonePlainObjectEntriesIsolated(
  obj: object,
  ancestors: ReadonlyArray<object>,
  isolateSessionDelta: boolean
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  const keys = Object.keys(obj);
  for (const key of keys) {
    let item: unknown;
    try {
      item = (obj as Record<string, unknown>)[key];
    } catch {
      continue;
    }
    if (
      isolateSessionDelta &&
      key === 'sessionDelta' &&
      item !== null &&
      typeof item === 'object' &&
      !Array.isArray(item) &&
      isPlainObject(item)
    ) {
      try {
        setSafeOwnProperty(
          out,
          key,
          clonePlainObjectEntriesIsolated(item, [...ancestors, item], false)
        );
      } catch {
        continue;
      }
      continue;
    }
    const next = cloneStructuredFallback(item, 1, {
      seen: new WeakSet<object>(ancestors),
      nodes: 0,
    });
    if (next === DROP_LEAF || next === ABORT_VALUE) continue;
    setSafeOwnProperty(out, key, next);
  }
  return out;
}

/** Clone a root worker result leaf-by-leaf, returning `undefined` if nothing is cloneable. */
export function cloneStructuredRoot(value: unknown): unknown {
  const cloned =
    value !== null && typeof value === 'object' && !Array.isArray(value) && isPlainObject(value)
      ? clonePlainObjectEntriesIsolated(value, [value], true)
      : cloneStructuredFallback(value, 0, { seen: new WeakSet(), nodes: 0 });
  return cloned === DROP_LEAF || cloned === ABORT_VALUE ? undefined : cloned;
}
