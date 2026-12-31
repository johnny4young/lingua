/**
 * Reads a zip's central directory, which decides what entries exist and where
 * their data starts and ends. Any local header that disagrees with it, or that
 * it does not list, makes the archive malformed: another reader would show
 * different files. `rust/desktop/src/bundle_ops.rs` applies the same rules.
 *
 * Every helper returns `null` for a malformed archive and does linear work.
 */

const LOCAL_HEADER = 0x04034b50;
const CENTRAL_HEADER = 0x02014b50;
const END_RECORD = 0x06054b50;
const ZIP64_END_RECORD = 0x06064b50;
const ZIP64_LOCATOR = 0x07064b50;

const LOCAL_HEADER_BYTES = 30;
const CENTRAL_HEADER_BYTES = 46;
const END_RECORD_BYTES = 22;
const ZIP64_END_RECORD_BYTES = 56;
const ZIP64_LOCATOR_BYTES = 20;

const ENCRYPTED_FLAG = 0x0001;
/** Sizes and checksum follow the content instead of being in the local header. */
const DATA_DESCRIPTOR_FLAG = 0x0008;
const UTF8_NAME_FLAG = 0x0800;

const ZIP64_FIELD = 0x0001;
const UNICODE_PATH_FIELD = 0x7075;
/** A 32-bit field with this value has its real value in the ZIP64 field. */
const IN_ZIP64_FIELD = 0xffffffff;

const CP437_UPPER =
  'ÇüéâäàåçêëèïîìÄÅÉæÆôöòûùÿÖÜ¢£¥₧ƒáíóúñÑªº¿⌐¬½¼¡«»░▒▓│┤╡╢╖╕╣║╗╝╜╛┐' +
  '└┴┬├─┼╞╟╚╔╩╦╠═╬╧╨╤╥╙╘╒╓╫╪┘┌█▄▌▐▀αßΓπΣσµτΦΘΩδ∞φε∩≡±≥≤⌠⌡÷≈°∙·√ⁿ²■\u00a0';

export interface ZipEntry {
  readonly name: string;
  /** Compression method: 0 is stored, 8 is DEFLATE. */
  readonly method: number;
  readonly crc32: number;
  readonly originalSize: number;
  readonly data: Uint8Array;
}

/** Offset of the first header, and the value to add to every stored offset. */
interface DirectoryLocation {
  readonly start: number;
  readonly count: number;
  readonly prefix: number;
}

interface HeaderFields {
  readonly name: Uint8Array;
  readonly flags: number;
  readonly method: number;
  readonly crc32: number;
  readonly compressedSize: number;
  readonly originalSize: number;
  readonly offset: number;
  readonly unicodePath: Uint8Array | null;
  readonly end: number;
}

let crcTable: Uint32Array | null = null;

export function crc32(bytes: Uint8Array): number {
  if (!crcTable) {
    crcTable = new Uint32Array(256);
    for (let index = 0; index < 256; index += 1) {
      let value = index;
      for (let bit = 0; bit < 8; bit += 1) {
        value = value & 1 ? 0xedb88320 ^ (value >>> 1) : value >>> 1;
      }
      crcTable[index] = value;
    }
  }
  let crc = 0xffffffff;
  for (let index = 0; index < bytes.length; index += 1) {
    crc = crcTable[(crc ^ bytes[index]!) & 0xff]! ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

/**
 * Lists the archive's entries in central directory order. Returns
 * `too-many-entries` when it has more than `maxEntries`, before reading them.
 */
export function readZipDirectory(
  bytes: Uint8Array,
  maxEntries: number
): ZipEntry[] | 'too-many-entries' | null {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const directory = locateDirectory(view);
  if (!directory) return null;
  if (directory.count > maxEntries) return 'too-many-entries';

  const headers: { central: HeaderFields; index: number }[] = [];
  let at = directory.start;
  for (let index = 0; index < directory.count; index += 1) {
    const central = readHeader(bytes, view, at, true);
    if (!central) return null;
    headers.push({ central, index });
    at = central.end;
  }

  // In file order each byte is read once, and an entry that starts before the
  // previous one ends would expand the same data twice.
  headers.sort((left, right) => left.central.offset - right.central.offset);
  const entries = new Array<ZipEntry>(headers.length);
  let previousEnd = 0;
  for (const { central, index } of headers) {
    const start = central.offset + directory.prefix;
    if (start < previousEnd) return null;
    const local = readHeader(bytes, view, start, false);
    if (!local || !headersAgree(local, central)) return null;
    if (hasLocalHeader(bytes, previousEnd, start)) return null;
    const name = decodeName(central);
    if (name === null) return null;
    previousEnd = local.end + central.compressedSize;
    if (previousEnd > directory.start) return null;
    entries[index] = {
      name,
      method: central.method,
      crc32: central.crc32,
      originalSize: central.originalSize,
      data: bytes.subarray(local.end, previousEnd),
    };
  }
  return hasLocalHeader(bytes, previousEnd, bytes.length) ? null : entries;
}

function locateDirectory(view: DataView): DirectoryLocation | null {
  const last = view.byteLength - END_RECORD_BYTES;
  const first = Math.max(0, last - 0xffff);
  for (let at = last; at >= first; at -= 1) {
    if (view.getUint32(at, true) !== END_RECORD) continue;
    // The signature can also be part of the archive comment.
    if (at + END_RECORD_BYTES + view.getUint16(at + 20, true) > view.byteLength) {
      continue;
    }
    const directory =
      readZip64EndRecord(view, at) ?? readEndRecord(view, at);
    if (directory) return directory;
  }
  return null;
}

function readEndRecord(view: DataView, at: number): DirectoryLocation | null {
  const count = view.getUint16(at + 10, true);
  const size = view.getUint32(at + 12, true);
  const offset = view.getUint32(at + 16, true);
  const spansDisks =
    view.getUint32(at + 4, true) !== 0 || view.getUint16(at + 8, true) !== count;
  if (spansDisks) return null;
  if (count === 0) return offset > at ? null : { start: at, count, prefix: 0 };
  // The stored offset is exact unless something was prepended to the archive.
  // Trying it first matters: a ZIP64 record between the directory and this one
  // makes `at - size` point past the first header.
  for (const start of [offset, at - size]) {
    if (start < offset || start + CENTRAL_HEADER_BYTES > at) continue;
    if (view.getUint32(start, true) !== CENTRAL_HEADER) continue;
    return { start, count, prefix: start - offset };
  }
  return null;
}

function readZip64EndRecord(
  view: DataView,
  endRecordAt: number
): DirectoryLocation | null {
  const needsZip64 =
    view.getUint16(endRecordAt + 10, true) === 0xffff ||
    view.getUint32(endRecordAt + 12, true) === IN_ZIP64_FIELD ||
    view.getUint32(endRecordAt + 16, true) === IN_ZIP64_FIELD;
  const locator = endRecordAt - ZIP64_LOCATOR_BYTES;
  if (!needsZip64 || locator < 0) return null;
  if (view.getUint32(locator, true) !== ZIP64_LOCATOR) return null;

  const recordOffset = readUint64(view, locator + 8);
  // A prefix before the archive shifts the record from its stored offset.
  for (const at of [recordOffset, locator - ZIP64_END_RECORD_BYTES]) {
    if (at < recordOffset || at + ZIP64_END_RECORD_BYTES > locator) continue;
    if (view.getUint32(at, true) !== ZIP64_END_RECORD) continue;
    if (at + 12 + readUint64(view, at + 4) !== locator) continue;
    const count = readUint64(view, at + 32);
    const spansDisks =
      view.getUint32(at + 16, true) !== 0 ||
      view.getUint32(at + 20, true) !== 0 ||
      readUint64(view, at + 24) !== count;
    const prefix = at - recordOffset;
    const start = readUint64(view, at + 48) + prefix;
    if (spansDisks || start + count * CENTRAL_HEADER_BYTES > at) return null;
    return { start, count, prefix };
  }
  return null;
}

/** Rounds above 2^53, which is far past any offset the callers accept. */
function readUint64(view: DataView, at: number): number {
  return view.getUint32(at, true) + view.getUint32(at + 4, true) * 2 ** 32;
}

function readHeader(
  bytes: Uint8Array,
  view: DataView,
  at: number,
  isCentral: boolean
): HeaderFields | null {
  const fixedBytes = isCentral ? CENTRAL_HEADER_BYTES : LOCAL_HEADER_BYTES;
  if (at + fixedBytes > bytes.length) return null;
  if (view.getUint32(at, true) !== (isCentral ? CENTRAL_HEADER : LOCAL_HEADER)) {
    return null;
  }
  // From the flags to the extra field length both headers hold the same fields.
  const shared = at + (isCentral ? 8 : 6);
  const nameEnd = at + fixedBytes + view.getUint16(shared + 20, true);
  const extraEnd = nameEnd + view.getUint16(shared + 22, true);
  const end = extraEnd + (isCentral ? view.getUint16(at + 32, true) : 0);
  if (end > bytes.length) return null;
  const extra = readExtraFields(view, nameEnd, extraEnd);
  if (!extra) return null;

  const sizes = {
    originalSize: view.getUint32(shared + 16, true),
    compressedSize: view.getUint32(shared + 12, true),
    offset: isCentral ? view.getUint32(at + 42, true) : 0,
  };
  if (extra.zip64) {
    // The field holds only the values that did not fit, in this order.
    let { start } = extra.zip64;
    for (const key of ['originalSize', 'compressedSize', 'offset'] as const) {
      if (sizes[key] !== IN_ZIP64_FIELD) continue;
      if (start + 8 > extra.zip64.end) return null;
      sizes[key] = readUint64(view, start);
      start += 8;
    }
  }
  return {
    name: bytes.subarray(at + fixedBytes, nameEnd),
    flags: view.getUint16(shared, true),
    method: view.getUint16(shared + 2, true),
    crc32: view.getUint32(shared + 8, true),
    ...sizes,
    unicodePath: extra.unicodePath
      ? bytes.subarray(extra.unicodePath.start, extra.unicodePath.end)
      : null,
    end,
  };
}

interface FieldRange {
  readonly start: number;
  readonly end: number;
}

/** Finds the fields that change how an entry is read; each may appear once. */
function readExtraFields(
  view: DataView,
  from: number,
  extraEnd: number
): { zip64: FieldRange | null; unicodePath: FieldRange | null } | null {
  let zip64: FieldRange | null = null;
  let unicodePath: FieldRange | null = null;
  let at = from;
  while (at + 4 <= extraEnd) {
    const id = view.getUint16(at, true);
    const start = at + 4;
    const end = start + view.getUint16(at + 2, true);
    if (end > extraEnd) return null;
    if (id === ZIP64_FIELD) {
      if (zip64) return null;
      zip64 = { start, end };
    } else if (id === UNICODE_PATH_FIELD) {
      if (unicodePath || end - start < 5) return null;
      unicodePath = { start, end };
    }
    at = end;
  }
  return { zip64, unicodePath };
}

function headersAgree(local: HeaderFields, central: HeaderFields): boolean {
  const streamed = (local.flags & DATA_DESCRIPTOR_FLAG) !== 0;
  const sameValue = (key: 'crc32' | 'compressedSize' | 'originalSize') =>
    local[key] === central[key] || (streamed && local[key] === 0);
  return (
    local.method === central.method &&
    ((local.flags | central.flags) & ENCRYPTED_FLAG) === 0 &&
    sameValue('crc32') &&
    sameValue('compressedSize') &&
    sameValue('originalSize') &&
    sameBytes(local.name, central.name) &&
    sameBytes(local.unicodePath, central.unicodePath)
  );
}

function sameBytes(left: Uint8Array | null, right: Uint8Array | null): boolean {
  if (!left || !right) return left === right;
  if (left.length !== right.length) return false;
  for (let index = 0; index < left.length; index += 1) {
    if (left[index] !== right[index]) return false;
  }
  return true;
}

function decodeUtf8(bytes: Uint8Array): string | null {
  try {
    // A byte order mark stays in the name instead of being dropped from it.
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    return null;
  }
}

/** Without the UTF-8 flag, a name that is not UTF-8 uses the original charset. */
function decodeName({ name: raw, flags, unicodePath }: HeaderFields): string | null {
  const utf8 = decodeUtf8(raw);
  const isFlaggedUtf8 = (flags & UTF8_NAME_FLAG) !== 0;
  if (isFlaggedUtf8 && utf8 === null) return null;
  const name =
    utf8 ??
    Array.from(raw, byte =>
      byte < 0x80 ? String.fromCharCode(byte) : CP437_UPPER[byte - 0x80]
    ).join('');
  if (!unicodePath) return name;

  // The field starts with a version and the checksum of the name it replaces.
  const checksum = new DataView(unicodePath.buffer, unicodePath.byteOffset + 1, 4);
  if (checksum.getUint32(0, true) !== crc32(raw)) return name;
  const spelled = decodeUtf8(unicodePath.subarray(5));
  if (spelled === null) return name;
  const agrees = isFlaggedUtf8 ? spelled === name : isSpellingOf(spelled, name);
  return agrees ? spelled : null;
}

/**
 * Whether the Unicode path can be the full spelling of `name`, which lost
 * letters to an old charset or is a DOS short name.
 */
function isSpellingOf(unicode: string, name: string): boolean {
  const spelled = unicode.toLowerCase().split('/');
  const stored = name.toLowerCase().split('/');
  return (
    spelled.length === stored.length &&
    spelled.every((segment, index) => isSegmentSpellingOf(segment, stored[index]!))
  );
}

function isSegmentSpellingOf(spelled: string, stored: string): boolean {
  if (spelled === stored) return true;
  // The empty segment after a final `/` is what makes an entry a folder.
  if (spelled === '' || stored === '') return false;
  const [spelledStem, spelledExtension] = splitExtension(spelled);
  const [storedStem, storedExtension] = splitExtension(stored);
  if (spelledExtension !== storedExtension) {
    // No charset loses an ASCII letter, or the extension as a whole.
    if (isAscii(spelledExtension) || storedExtension === '') return false;
    if (!agreesInAscii(spelledExtension, storedExtension)) return false;
  }
  // `LONGFI~1.TXT` keeps, in order, some letters of the long name.
  const shortName = storedStem.length <= 8 && /^(.+)~[0-9]+$/u.exec(storedStem);
  if (shortName && isSubsequence(asciiOnly(shortName[1]!), spelledStem)) return true;
  return (
    !(isAscii(spelled) && isAscii(stored)) && agreesInAscii(spelledStem, storedStem)
  );
}

/** The extension keeps its dot. A name that only starts with one has none. */
function splitExtension(segment: string): [stem: string, extension: string] {
  const dot = segment.lastIndexOf('.');
  return dot <= 0 ? [segment, ''] : [segment.slice(0, dot), segment.slice(dot)];
}

/** Whether both can be the same text, if a charset lost the other letters. */
function agreesInAscii(left: string, right: string): boolean {
  const leftAscii = asciiOnly(left);
  const rightAscii = asciiOnly(right);
  return isSubsequence(leftAscii, rightAscii) || isSubsequence(rightAscii, leftAscii);
}

function isAscii(text: string): boolean {
  return asciiOnly(text) === text;
}

function asciiOnly(text: string): string {
  return text.replace(/[^\0-\x7f]/gu, '');
}

function isSubsequence(part: string, whole: string): boolean {
  let matched = 0;
  for (let index = 0; index < whole.length && matched < part.length; index += 1) {
    if (whole[index] === part[matched]) matched += 1;
  }
  return matched === part.length;
}

function hasLocalHeader(bytes: Uint8Array, start: number, end: number): boolean {
  for (let at = start; at + 4 <= end; at += 1) {
    if (
      bytes[at] === 0x50 &&
      bytes[at + 1] === 0x4b &&
      bytes[at + 2] === 0x03 &&
      bytes[at + 3] === 0x04
    ) {
      return true;
    }
  }
  return false;
}
