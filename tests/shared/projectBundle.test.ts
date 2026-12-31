import { readdirSync, readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { deflateSync, strToU8, zipSync } from 'fflate';
import {
  BUNDLE_REJECT_REASONS,
  BUNDLE_EXPORT_REJECT_REASONS,
  MAX_BUNDLE_FILES,
  ProjectBundleExportError,
  PROJECT_BUNDLE_MANIFEST_NAME,
  PROJECT_BUNDLE_VERSION,
  packBundle,
  projectBundleExportLimit,
  unpackBundle,
  validateBundleEntryPath,
  type ProjectBundleFile,
} from '../../src/shared/projectBundle';
import { MAX_BUNDLE_FOLDER_DEPTH } from '../../src/shared/projectBundleLimits';

const CREATED_AT = '2026-05-30T00:00:00.000Z';

function file(path: string, content = `// ${path}`): ProjectBundleFile {
  return { path, bytes: strToU8(content) };
}

function patchDeclaredUncompressedSize(
  input: Uint8Array,
  declaredBytes: number
): Uint8Array {
  const output = input.slice();
  const view = new DataView(output.buffer, output.byteOffset, output.byteLength);
  for (let offset = 0; offset <= output.byteLength - 4; offset += 1) {
    const signature = view.getUint32(offset, true);
    if (signature === 0x04034b50) view.setUint32(offset + 22, declaredBytes, true);
    if (signature === 0x02014b50) view.setUint32(offset + 24, declaredBytes, true);
  }
  return output;
}

describe('validateBundleEntryPath', () => {
  it('accepts and normalizes plain + nested relative paths', () => {
    expect(validateBundleEntryPath('index.js')).toBe('index.js');
    expect(validateBundleEntryPath('src/utils/math.ts')).toBe('src/utils/math.ts');
  });

  it('collapses redundant separators and `.` segments', () => {
    expect(validateBundleEntryPath('src//a/./b.ts')).toBe('src/a/b.ts');
    expect(validateBundleEntryPath('a/')).toBe('a');
  });

  it('rejects traversal, absolute, drive-letter, backslash, and empty paths', () => {
    expect(validateBundleEntryPath('../etc/passwd')).toBeNull();
    expect(validateBundleEntryPath('a/../../b')).toBeNull();
    expect(validateBundleEntryPath('/etc/passwd')).toBeNull();
    expect(validateBundleEntryPath('C:\\Windows\\system32')).toBeNull();
    expect(validateBundleEntryPath('a\\..\\b')).toBeNull();
    expect(validateBundleEntryPath('a\0b')).toBeNull();
    expect(validateBundleEntryPath('')).toBeNull();
    expect(validateBundleEntryPath('.')).toBeNull();
    expect(validateBundleEntryPath('/')).toBeNull();
  });
});

describe('packBundle', () => {
  it('round-trips through unpackBundle with a manifest', () => {
    const zip = packBundle([file('index.js'), file('src/lib.ts')], {
      createdAt: CREATED_AT,
      entryFile: 'index.js',
      languageHint: 'javascript',
    });
    const result = unpackBundle(zip);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.files.map((f) => f.path).sort()).toEqual([
      'index.js',
      'src/lib.ts',
    ]);
    expect(result.manifest).toMatchObject({
      version: PROJECT_BUNDLE_VERSION,
      createdAt: CREATED_AT,
      entryFile: 'index.js',
      languageHint: 'javascript',
      fileCount: 2,
    });
    // The manifest itself never lands in the extracted file set.
    expect(
      result.files.some((f) => f.path === PROJECT_BUNDLE_MANIFEST_NAME)
    ).toBe(false);
  });

  it('preserves bytes exactly (binary-safe)', () => {
    const bytes = new Uint8Array([0, 1, 2, 250, 251, 255]);
    const zip = packBundle([{ path: 'asset.bin', bytes }], { createdAt: CREATED_AT });
    const result = unpackBundle(zip);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(Array.from(result.files[0]!.bytes)).toEqual(Array.from(bytes));
  });

  it('keeps a root file named like the object prototype', () => {
    const zip = packBundle([file('__proto__'), file('src/__proto__'), file('a.ts')], {
      createdAt: CREATED_AT,
    });
    const result = unpackBundle(zip);
    expect(result.ok && result.manifest?.fileCount).toBe(3);
    expect(result.ok && result.files).toEqual([
      file('__proto__'),
      file('src/__proto__'),
      file('a.ts'),
    ]);
  });

  it('throws on an unsafe entry path instead of packing it', () => {
    expect(() =>
      packBundle([file('../escape.js')], { createdAt: CREATED_AT })
    ).toThrow(RangeError);
  });

  it('rejects normalized path collisions instead of overwriting a file', () => {
    expect(() =>
      packBundle([file('src//a.ts'), file('src/a.ts')], {
        createdAt: CREATED_AT,
      })
    ).toThrow(/Duplicate bundle entry path/u);
  });

  it('throws when the file count exceeds the cap', () => {
    const many = Array.from({ length: MAX_BUNDLE_FILES + 1 }, (_, i) =>
      file(`f${i}.js`)
    );
    expect(() => packBundle(many, { createdAt: CREATED_AT })).toThrow(RangeError);
  });

  it('fails the whole export with a typed reason when one file exceeds its cap', () => {
    expect(() =>
      packBundle(
        [{ path: 'large.bin', bytes: new Uint8Array(9) }],
        { createdAt: CREATED_AT },
        { maxEntryBytes: 8 }
      )
    ).toThrow(
      expect.objectContaining<Pick<ProjectBundleExportError, 'reason'>>({
        reason: 'entry-too-large',
      })
    );
  });

  it('never creates a bundle that exceeds its aggregate import budget', () => {
    expect(() =>
      packBundle(
        [
          { path: 'a.bin', bytes: new Uint8Array(60) },
          { path: 'b.bin', bytes: new Uint8Array(60) },
        ],
        { createdAt: CREATED_AT },
        { maxUncompressedBytes: 100 }
      )
    ).toThrow(
      expect.objectContaining<Pick<ProjectBundleExportError, 'reason'>>({ reason: 'too-large' })
    );
  });

  it('rejects compressed output larger than the importer accepts', () => {
    expect(() =>
      packBundle(
        [file('a.js')],
        { createdAt: CREATED_AT },
        { maxBundleBytes: 4 }
      )
    ).toThrow(
      expect.objectContaining<Pick<ProjectBundleExportError, 'reason'>>({ reason: 'too-large' })
    );
  });

  it('does not let a caller widen production export caps', () => {
    expect(
      projectBundleExportLimit(MAX_BUNDLE_FILES, 0, 0, {
        maxFiles: Number.MAX_SAFE_INTEGER,
      })
    ).toBe('too-many-files');
  });

});

describe('unpackBundle guards', () => {
  it('rejects empty input', () => {
    expect(unpackBundle(new Uint8Array(0))).toEqual({
      ok: false,
      reason: 'empty',
    });
  });

  it('rejects non-zip bytes as malformed', () => {
    const result = unpackBundle(strToU8('not a zip at all'));
    expect(result).toEqual({ ok: false, reason: 'malformed-zip' });
  });

  it('rejects a bundle larger than the compressed cap', () => {
    const zip = packBundle([file('a.js')], { createdAt: CREATED_AT });
    const result = unpackBundle(zip, { maxBundleBytes: 4 });
    expect(result).toEqual({ ok: false, reason: 'too-large' });
  });

  it.each(['electron-export.zip', 'rust-export.zip'])(
    'reads %s, which the Rust desktop shell also imports',
    (name) => {
      const zip = readFileSync(
        new URL(`../fixtures/project-bundle/${name}`, import.meta.url)
      );
      const result = unpackBundle(new Uint8Array(zip));
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.rejects).toEqual([]);
      expect(result.manifest?.entryFile).toBe('src/índice.ts');
      expect(
        Object.fromEntries(result.files.map((f) => [f.path, Array.from(f.bytes)]))
      ).toEqual({
        'assets/blob.bin': [0, 255, 80, 75, 3, 4, 10, 13],
        'src/índice.ts': Array.from(strToU8('export const x = 7;\n')),
        'vacío.txt': [],
      });
    }
  );

  it('rejects entries that collide on a case-insensitive filesystem', () => {
    const zip = zipSync({
      'src/README.md': strToU8('upper'),
      'SRC/readme.md': strToU8('lower'),
    });
    expect(unpackBundle(zip)).toEqual({ ok: false, reason: 'malformed-zip' });
  });

  it('skips a traversal entry as a per-entry reject, never extracting it', () => {
    // Hand-build a hostile zip fflate would never produce via packBundle.
    const hostile = zipSync({
      'ok.js': strToU8('console.log(1)'),
      '../escape.js': strToU8('pwned'),
    });
    const result = unpackBundle(hostile);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.files.map((f) => f.path)).toEqual(['ok.js']);
    expect(result.rejects).toContainEqual({
      path: '../escape.js',
      reason: 'path-traversal',
    });
  });

  it('rejects an oversize entry while keeping the rest', () => {
    const zip = zipSync({
      'big.txt': strToU8('x'.repeat(64)),
      'small.txt': strToU8('ok'),
    });
    const result = unpackBundle(zip, { maxEntryBytes: 16 });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.files.map((f) => f.path)).toEqual(['small.txt']);
    expect(result.rejects).toContainEqual({
      path: 'big.txt',
      reason: 'entry-too-large',
    });
  });

  it('trips the zip-bomb guard when total uncompressed size crosses the cap', () => {
    const zip = zipSync({
      'a.txt': strToU8('x'.repeat(40)),
      'b.txt': strToU8('y'.repeat(40)),
    });
    const result = unpackBundle(zip, { maxUncompressedBytes: 50 });
    expect(result).toEqual({ ok: false, reason: 'zip-bomb' });
  });

  it('counts actual inflated bytes when a hostile header understates its size', () => {
    const zip = zipSync({ 'dishonest.txt': strToU8('x'.repeat(256)) });
    const dishonest = patchDeclaredUncompressedSize(zip, 1);
    expect(
      unpackBundle(dishonest, {
        maxEntryBytes: 512,
        maxUncompressedBytes: 64,
      })
    ).toEqual({ ok: false, reason: 'zip-bomb' });
  });

  it('counts manifest bytes toward the zip-bomb guard before previewing files', () => {
    const zip = zipSync({
      [PROJECT_BUNDLE_MANIFEST_NAME]: strToU8('x'.repeat(64)),
      'small.txt': strToU8('ok'),
    });
    const result = unpackBundle(zip, { maxUncompressedBytes: 50 });
    expect(result).toEqual({ ok: false, reason: 'zip-bomb' });
  });

  it('trips the too-many-files guard', () => {
    const zip = zipSync({
      'a.txt': strToU8('1'),
      'b.txt': strToU8('2'),
      'c.txt': strToU8('3'),
    });
    const result = unpackBundle(zip, { maxFiles: 2 });
    expect(result).toEqual({ ok: false, reason: 'too-many-files' });
  });

  it('rejects a manifest-only / directory-only bundle as no-files', () => {
    const zip = zipSync({ 'dir/': new Uint8Array(0) });
    expect(unpackBundle(zip)).toEqual({ ok: false, reason: 'no-files' });
  });

  it('imports loose files when the manifest is absent or wrong-version', () => {
    const noManifest = zipSync({ 'a.js': strToU8('1') });
    const r1 = unpackBundle(noManifest);
    expect(r1.ok).toBe(true);
    if (r1.ok) expect(r1.manifest).toBeNull();

    const badVersion = zipSync({
      'a.js': strToU8('1'),
      [PROJECT_BUNDLE_MANIFEST_NAME]: strToU8(
        JSON.stringify({ version: 99, createdAt: CREATED_AT, fileCount: 1 })
      ),
    });
    const r2 = unpackBundle(badVersion);
    expect(r2.ok).toBe(true);
    if (r2.ok) expect(r2.manifest).toBeNull();
  });
});

describe('BUNDLE_REJECT_REASONS', () => {
  it('is sorted and free of duplicates (parity-test anchor)', () => {
    const arr = [...BUNDLE_REJECT_REASONS];
    expect(arr).toEqual([...arr].sort());
    expect(new Set(arr).size).toBe(arr.length);
  });

  it('contains every export reason', () => {
    expect(
      BUNDLE_EXPORT_REJECT_REASONS.every((reason) =>
        BUNDLE_REJECT_REASONS.includes(reason)
      )
    ).toBe(true);
  });
});

describe('repository metadata boundary', () => {
  const metadataPaths = JSON.parse(
    readFileSync(
      new URL(
        '../fixtures/project-bundle/repository-metadata-paths.json',
        import.meta.url
      ),
      'utf8'
    )
  ) as string[];

  it.each(metadataPaths)('rejects metadata path %s on every platform', entry => {
    expect(validateBundleEntryPath(entry)).toBeNull();
    expect(() => packBundle([file(entry)], { createdAt: CREATED_AT })).toThrow();
  });

  it.each([...metadataPaths, '.git/'])(
    'rejects an entire imported archive containing %s',
    entry => {
      const zip = zipSync({ 'safe.js': strToU8('42'), [entry]: strToU8('untrusted metadata') });
      expect(unpackBundle(zip)).toEqual({ ok: false, reason: 'path-traversal' });
    }
  );

  it('preserves ordinary Git-related source files', () => {
    const paths = ['.gitignore', '.gitattributes', '.github/workflows/test.yml', 'src/git.ts'];
    const packed = packBundle(
      paths.map(entry => file(entry)),
      { createdAt: CREATED_AT }
    );
    const result = unpackBundle(packed);
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.files.map(entry => entry.path)).toEqual(paths);
  });
});

describe('colon paths', () => {
  it('exports and imports POSIX names that contain a colon', () => {
    const paths = ['logs/2024-01-01T10:30.txt', 'notes:draft.md'];
    const packed = packBundle(
      paths.map(entry => file(entry)),
      { createdAt: CREATED_AT }
    );
    const result = unpackBundle(packed);
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.files.map(entry => entry.path)).toEqual(paths);
  });

  it('rejects alternate data streams only for a Windows destination', () => {
    expect(validateBundleEntryPath('notes:draft.md', { windowsTarget: true })).toBeNull();
    const zip = zipSync({ 'safe.js': strToU8('42'), 'notes:stream': strToU8('hidden') });
    const result = unpackBundle(zip, { windowsTarget: true });
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.files.map(entry => entry.path)).toEqual(['safe.js']);
      expect(result.rejects).toEqual([{ path: 'notes:stream', reason: 'path-traversal' }]);
    }
  });

  it('still rejects drive-letter paths on every platform', () => {
    expect(validateBundleEntryPath('C:/Windows/evil.txt')).toBeNull();
    expect(validateBundleEntryPath('c:relative.txt')).toBeNull();
  });
});

describe('folder depth', () => {
  const nested = (folders: number) => file(`${'a/'.repeat(folders)}f.txt`);

  it('exports a file at the limit that it can import', () => {
    const deepest = nested(MAX_BUNDLE_FOLDER_DEPTH);
    const result = unpackBundle(packBundle([deepest], { createdAt: CREATED_AT }));
    expect(result.ok && result.files.map(entry => entry.path)).toEqual([deepest.path]);
  });

  it('refuses to export one folder deeper', () => {
    expect(() =>
      packBundle([nested(MAX_BUNDLE_FOLDER_DEPTH + 1)], { createdAt: CREATED_AT })
    ).toThrow(expect.objectContaining({ reason: 'too-large' }));
  });
});

describe('bundle messages', () => {
  it.each(['en', 'es'])('names the folder limit and the reserved file in %s', locale => {
    const copy = JSON.parse(
      readFileSync(
        new URL(`../../src/renderer/i18n/locales/${locale}/common.json`, import.meta.url),
        'utf8'
      )
    ) as Record<string, string>;
    for (const action of ['export', 'reject']) {
      expect(copy[`projectBundle.${action}.too-large`]).toMatch(
        new RegExp(`\\b${MAX_BUNDLE_FOLDER_DEPTH}\\b`, 'u')
      );
    }
    expect(copy['projectBundle.export.reserved-name']).toContain(PROJECT_BUNDLE_MANIFEST_NAME);
  });
});

describe('archives shared with the Rust desktop shell', () => {
  const folder = new URL('../fixtures/project-bundle/archives/', import.meta.url);
  const expected = JSON.parse(
    readFileSync(new URL('expected.json', folder), 'utf8')
  ) as Record<string, { files: Record<string, number> } | { reason: string }>;

  it('has an expected result for every archive', () => {
    const archives = readdirSync(folder).filter(name => name.endsWith('.zip'));
    expect(archives.sort()).toEqual(Object.keys(expected).sort());
  });

  it.each(Object.entries(expected))('reads %s', (name, outcome) => {
    const result = unpackBundle(new Uint8Array(readFileSync(new URL(name, folder))));
    expect(
      result.ok
        ? { files: Object.fromEntries(result.files.map(f => [f.path, f.bytes.length])) }
        : { reason: result.reason }
    ).toEqual(outcome);
    if (result.ok) expect(result.rejects).toEqual([]);
  });
});

describe('entry names shared with the Rust desktop shell', () => {
  const names = JSON.parse(
    readFileSync(
      new URL('../fixtures/project-bundle/entry-names.json', import.meta.url),
      'utf8'
    )
  ) as Record<
    'refused' | 'refusedOnWindows' | 'reservedOnExport' | 'accepted',
    string[]
  >;

  it.each(names.refused)('refuses %j on every platform', name => {
    expect(validateBundleEntryPath(name)).toBeNull();
    expect(validateBundleEntryPath(name, { windowsTarget: true })).toBeNull();
  });

  it.each([...names.refusedOnWindows, ...names.accepted])(
    'exports and imports %j outside Windows',
    name => {
      const result = unpackBundle(packBundle([file(name)], { createdAt: CREATED_AT }));
      expect(result.ok && result.files.map(entry => entry.path)).toEqual([name]);
    }
  );

  it.each(names.reservedOnExport)('refuses to export %j in the root', name => {
    expect(() => packBundle([file('ok.js'), file(name)], { createdAt: CREATED_AT })).toThrow(
      expect.objectContaining({ reason: 'reserved-name' })
    );
  });

  /** What each app does with an unsafe `name` that comes with a safe file. */
  function importBoth(name: string, windowsTarget: boolean) {
    const zip = zipSync({ 'safe.js': strToU8('42'), [name]: strToU8('x') });
    const outcome = (refuseUnsafePaths: boolean) => {
      const result = unpackBundle(zip, { windowsTarget, refuseUnsafePaths });
      return result.ok
        ? {
            files: result.files.map(entry => entry.path),
            skipped: result.rejects.map(entry => entry.path),
          }
        : result.reason;
    };
    return { electron: outcome(false), rust: outcome(true) };
  }

  it.each(names.refusedOnWindows)('refuses %j only on Windows', name => {
    expect(importBoth(name, true)).toEqual({
      electron: { files: ['safe.js'], skipped: [name] },
      rust: 'path-traversal',
    });
    const kept = { files: ['safe.js', name], skipped: [] };
    expect(importBoth(name, false)).toEqual({ electron: kept, rust: kept });
  });

  it.each(names.refusedOnWindows)('refuses a folder entry %j/ only on Windows', name => {
    const files = { files: ['safe.js'], skipped: [] };
    expect(importBoth(`${name}/`, true)).toEqual({ electron: files, rust: 'path-traversal' });
    expect(importBoth(`${name}/`, false)).toEqual({ electron: files, rust: files });
  });

  it.each(names.accepted)('imports %j on Windows', name => {
    const kept = { files: ['safe.js', name], skipped: [] };
    // `zipSync` loses `__proto__`, so the path check covers that name.
    if (name !== '__proto__') {
      expect(importBoth(name, true)).toEqual({ electron: kept, rust: kept });
    }
    expect(validateBundleEntryPath(name, { windowsTarget: true })).toBe(name);
  });

  it.each(['./', './src/', '/', './/', '/./'])('has nothing to refuse in %j', name => {
    expect(importBoth(name, true).rust).toEqual({ files: ['safe.js'], skipped: [] });
  });

  it.each(['../', './../', '/etc/'])('refuses the folder entry %j', name => {
    expect(importBoth(name, false).rust).toBe('path-traversal');
  });
});

describe('crafted archives', () => {
  const LOCAL_CRC = 14;
  const CENTRAL_CRC = 16;

  /** Rewrites one 32-bit field in both headers of a single-entry archive. */
  function patchField(zip: Uint8Array, offsetFromCrc: number, value: number): void {
    const view = new DataView(zip.buffer, zip.byteOffset, zip.byteLength);
    const central = view.getUint32(zip.byteLength - 6, true);
    view.setUint32(LOCAL_CRC + offsetFromCrc, value, true);
    view.setUint32(central + CENTRAL_CRC + offsetFromCrc, value, true);
  }

  it('stops at more content than the headers declare', () => {
    const zip = zipSync({ 'a.txt': strToU8('x'.repeat(4096)) });
    expect(unpackBundle(patchDeclaredUncompressedSize(zip, 16))).toEqual({
      ok: false,
      reason: 'malformed-zip',
    });
  });

  it('refuses compressed data that continues long after its stream ends', () => {
    // The inflater copies the unused input on every step, so reading it all
    // would take time proportional to the square of its size.
    const stream = deflateSync(strToU8('content'));
    const padded = new Uint8Array(1024 * 1024);
    padded.set(stream);
    const zip = zipSync({ 'a.txt': [padded, { level: 0 }] });
    const view = new DataView(zip.buffer, zip.byteOffset, zip.byteLength);
    const central = view.getUint32(zip.byteLength - 6, true);
    view.setUint16(8, 8, true);
    view.setUint16(central + 10, 8, true);
    patchField(zip, 8, 'content'.length);
    expect(unpackBundle(zip)).toEqual({ ok: false, reason: 'malformed-zip' });
  });

  it('bounds the entries of an archive that holds only folders', () => {
    const folders = Object.fromEntries(
      Array.from({ length: 133 }, (_, index) => [`${index}/`, new Uint8Array(0)])
    );
    expect(unpackBundle(zipSync(folders), { maxFiles: 2 })).toEqual({
      ok: false,
      reason: 'too-many-files',
    });
  });

  it('refuses a file that is also a folder', () => {
    for (const names of [
      ['src', 'src/'],
      ['src/a.txt', 'src-b.txt', 'src'],
      ['\u00e9/a.txt', 'e\u0301'],
    ]) {
      const zip = zipSync(Object.fromEntries(names.map(name => [name, new Uint8Array(0)])));
      expect(unpackBundle(zip)).toEqual({ ok: false, reason: 'malformed-zip' });
    }
  });

  it('checks the Unicode path field like any other name', () => {
    const name = strToU8('safe.txt');
    const read = (path: string) => {
      const [checksum] = new Uint32Array(
        zipSync({ x: [name, { level: 0 }] }).slice(LOCAL_CRC, LOCAL_CRC + 4).buffer
      );
      const field = new Uint8Array(5 + strToU8(path).length);
      field[0] = 1;
      new DataView(field.buffer).setUint32(1, checksum!, true);
      field.set(strToU8(path), 5);
      return unpackBundle(zipSync({ 'safe.txt': [name, { extra: { 0x7075: field } }] }));
    };
    expect(read('other.txt')).toMatchObject({ files: [{ path: 'other.txt' }] });
    expect(read('.git/config')).toEqual({ ok: false, reason: 'path-traversal' });
    expect(read('../other.txt')).toEqual({ ok: false, reason: 'no-files' });
  });

  it.each([
    // A `$` regex took about 30 seconds.
    ['trailing spaces', 4, `${' '.repeat(65_000)}x`],
    // Normalizing sorts a run of marks by class, one insertion at a time.
    ['combining marks', 16, `${'\u0301'.repeat(16_000)}${'\u0327'.repeat(16_000)}x`],
  ])('reads a very long name with many %s in linear time', (_, count, name) => {
    const names = Array.from({ length: count }, (_unused, index) => `${name}${index}`);
    const zip = zipSync(Object.fromEntries(names.map(entry => [entry, strToU8('x')])));
    const start = performance.now();
    const result = unpackBundle(zip);
    expect(performance.now() - start).toBeLessThan(5_000);
    expect(result.ok && result.files.map(entry => entry.path)).toEqual(names);
  });
});
