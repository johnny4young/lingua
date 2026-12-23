/** Nesting a later run can still receive: Chrome reads nested arrays as `null` from about 735 levels. */
const MAX_SHARED_DEPTH = 700;

/** Date, RegExp, Error, buffers, URL, Promise…: state lives outside the enumerable fields. */
function isPlatformObject(value: object): boolean {
  if (ArrayBuffer.isView(value)) return true;
  if (Array.isArray(value) || value instanceof Map || value instanceof Set) return false;
  if (Object.prototype.toString.call(value) === '[object Object]') return false;
  // A class can name its own tag; its fields still copy one by one.
  return !(Symbol.toStringTag in value && Object.keys(value).length > 0);
}

function canClone(value: object): boolean {
  try {
    structuredClone(value);
    return true;
  } catch {
    return false;
  }
}

/**
 * Copies what a run hands to later ones: a value arrives whole or not at all.
 * A function, Promise or other object structured clone rejects is left out of
 * an object and reads `null` in an array or as a Map value, as JSON does; a Set
 * or Map key cannot say that, so the collection is rejected with it. Any other
 * failure drops the whole variable.
 */
function createShareableCopier() {
  const copies = new Map<object, unknown>();
  const order: object[] = [];
  const verdicts = new Map<object, boolean>();

  const isShareable = (value: unknown): boolean => {
    if (typeof value === 'function' || typeof value === 'symbol') return false;
    if (typeof value !== 'object' || value === null) return true;
    const known = verdicts.get(value);
    if (known !== undefined) return known;
    // Set first, so a Set that holds itself ends.
    verdicts.set(value, true);
    let verdict = true;
    if (ArrayBuffer.isView(value)) verdict = isShareable(value.buffer);
    else if (value instanceof Set) verdict = [...value].every(isShareable);
    else if (value instanceof Map) verdict = [...value.keys()].every(isShareable);
    else if (isPlatformObject(value)) verdict = canClone(value);
    verdicts.set(value, verdict);
    return verdict;
  };

  // Depth 0 is the run's result, 1 its maps of variables, 2 a variable.
  const copy = (value: unknown, depth: number): unknown => {
    if (!isShareable(value)) throw new TypeError('Not shareable');
    if (typeof value !== 'object' || value === null) return value;
    if (copies.has(value)) return copies.get(value);
    // Left for the final clone, where views of one buffer keep sharing it.
    if (isPlatformObject(value)) return value;
    if (depth > MAX_SHARED_DEPTH) throw new RangeError('Nested too deep to share');
    const register = <T extends object>(out: T): T => {
      copies.set(value, out);
      order.push(value);
      return out;
    };
    if (value instanceof Map) {
      const out = register(new Map<unknown, unknown>());
      for (const [key, item] of value) {
        out.set(copy(key, depth + 1), isShareable(item) ? copy(item, depth + 1) : null);
      }
      return out;
    }
    if (value instanceof Set) {
      const out = register(new Set<unknown>());
      for (const item of value) out.add(copy(item, depth + 1));
      return out;
    }
    const isArray = Array.isArray(value);
    // No prototype, so an own `__proto__` field is copied as a field.
    const out = register((isArray ? [] : Object.create(null)) as Record<string, unknown>);
    for (const key of Object.keys(value)) {
      const mark = order.length;
      try {
        const item = (value as Record<string, unknown>)[key];
        if (isShareable(item)) out[key] = copy(item, depth + 1);
        else if (isArray) out[key] = null;
      } catch (error) {
        if (depth > 1) throw error;
        // Forget its half-made copies: another variable may hold the same objects.
        for (const partial of order.splice(mark)) copies.delete(partial);
      }
    }
    // Trailing holes.
    if (isArray) out.length = value.length;
    return out;
  };

  return copy;
}

/** Snapshot of a run's result for the `captureStructuredResult` channel. */
export function safeJsWorkerStructuredResult(value: unknown): unknown {
  // A failed capture must not break the run.
  try {
    return structuredClone(createShareableCopier()(value, 0));
  } catch {
    return undefined;
  }
}
