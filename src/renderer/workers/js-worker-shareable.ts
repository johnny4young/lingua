/** Nesting a later run can still receive: Chrome reads nested arrays as `null` from about 735 levels. */
const MAX_SHARED_DEPTH = 700;

/** What structured clone drops from an Error: its own fields, a custom name, and Chrome's limits on `cause`. */
function isPlainError(value: Error): boolean {
  if (Object.keys(value).length > 0 || Object.hasOwn(value, 'cause')) return false;
  return (structuredClone(value) as Error | null)?.name === value.name;
}

const NATIVE_CODE = /\{\s*\[native code\]\s*\}$/;

/** Date, RegExp, buffers, URL, Promise…: state lives outside the enumerable fields. */
function isPlatformObject(value: object): boolean {
  if (ArrayBuffer.isView(value)) return true;
  if (Array.isArray(value) || value instanceof Map || value instanceof Set) return false;
  if (value instanceof Error) return isPlainError(value);
  if (Object.prototype.toString.call(value) === '[object Object]') return false;
  if (Object.keys(value).length === 0) return true;
  // A class can name its own tag; with fields, only a native constructor makes a platform object.
  for (
    let proto: object | null = Object.getPrototypeOf(value);
    proto !== null && proto !== Object.prototype;
    proto = Object.getPrototypeOf(proto)
  ) {
    const { constructor } = proto;
    if (typeof constructor === 'function' && NATIVE_CODE.test(Function.prototype.toString.call(constructor))) {
      return true;
    }
  }
  return false;
}

/** The fields to copy; an Error keeps its own in non-enumerable ones. */
function fieldsOf(value: object): string[] {
  if (!(value instanceof Error)) return Object.keys(value);
  const own = ['name', 'message', 'stack', 'cause', 'errors'].filter(key => key in value);
  return [...new Set([...own, ...Object.keys(value)])];
}

/** Fields added to a built-in, which structured clone would lose. A boxed string's are its characters. */
const hasAddedFields = (value: object) => !(value instanceof String) && Object.keys(value).length > 0;

/**
 * Whether a copied variable stays within the depth on its own. Objects it shares
 * with others count too: those variables can change or go before the next run.
 */
function isWithinDepth(value: unknown, depth = 0, seen = new Set<object>()): boolean {
  if (typeof value !== 'object' || value === null || seen.has(value)) return true;
  if (depth > MAX_SHARED_DEPTH) return false;
  seen.add(value);
  if (isPlatformObject(value)) return true;
  const children =
    value instanceof Map ? [...value].flat() : value instanceof Set ? [...value] : Object.values(value);
  return children.every(child => isWithinDepth(child, depth + 1, seen));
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
 * or Map key cannot say that, so the collection is rejected with it, as is a
 * built-in with added fields. Any other failure drops the whole variable.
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
    else if (value instanceof Set) verdict = !hasAddedFields(value) && [...value].every(isShareable);
    else if (value instanceof Map) verdict = !hasAddedFields(value) && [...value.keys()].every(isShareable);
    else if (isPlatformObject(value)) verdict = !hasAddedFields(value) && canClone(value);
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
    for (const key of fieldsOf(value)) {
      const mark = order.length;
      try {
        const item = (value as Record<string, unknown>)[key];
        if (isShareable(item)) out[key] = copy(item, depth + 1);
        else if (isArray) out[key] = null;
        if (depth === 1 && !isWithinDepth(out[key])) throw new RangeError('Nested too deep to share');
      } catch (error) {
        if (depth > 1) throw error;
        delete out[key];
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
