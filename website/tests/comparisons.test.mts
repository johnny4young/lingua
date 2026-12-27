import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

import { allComparisons, comparisonBySlug } from '../src/lib/comparisons.ts';

const websiteRoot = fileURLToPath(new URL('..', import.meta.url));
const repoRoot = path.resolve(websiteRoot, '..');
const read = (name: string) => readFileSync(path.join(repoRoot, name), 'utf8');

const VALID_VERDICTS = new Set(['yes', 'no', 'partial']);
const VOSEO_FORMS = [
  'elegí',
  'probá',
  'pegá',
  'copiá',
  'necesitás',
  'querés',
  'podés',
  'tenés',
  'usás',
  'sos',
  'vos',
] as const;
const VOSEO_PATTERN = new RegExp(`(?<![\\p{L}])(?:${VOSEO_FORMS.join('|')})(?![\\p{L}])`, 'iu');

test('Spanish voseo guard matches every listed form and ignores non-voseo words', () => {
  for (const form of VOSEO_FORMS) {
    assert.match(form, VOSEO_PATTERN, `voseo guard misses standalone "${form}"`);
    assert.match(`${form} Lingua`, VOSEO_PATTERN, `voseo guard misses "${form}" before space`);
    assert.match(`Usa ${form}.`, VOSEO_PATTERN, `voseo guard misses "${form}" before punctuation`);
  }
  for (const ok of ['nuevos', 'cursos', 'aviso', 'Elige', 'Prueba', 'Copia', 'Pega']) {
    assert.doesNotMatch(ok, VOSEO_PATTERN, `voseo guard false-positives on "${ok}"`);
  }
});

function assertNonEmptyTrimmed(value: unknown, label: string): void {
  assert.equal(typeof value, 'string', `${label}: expected string`);
  const str = value as string;
  assert.ok(str.trim().length > 0, `${label}: expected non-empty string`);
  assert.equal(str, str.trim(), `${label}: unexpected leading/trailing whitespace`);
}

function parseRuntimeModes(source: string): string[] {
  const match = source.match(/export const RUNTIME_MODES\s*=\s*\[([^\]]+)\]\s*as const/u);
  assert.ok(match, 'src/shared/runtimeModes.ts: could not parse RUNTIME_MODES');
  const modes = [...match[1].matchAll(/'([^']+)'/gu)].map(([, mode]) => mode);
  assert.ok(modes.length > 0, 'src/shared/runtimeModes.ts: RUNTIME_MODES is empty');
  return modes;
}

test('all comparison entries maintain bilingual parity, valid verdicts, and neutral Spanish', () => {
  const entries = allComparisons();
  assert.ok(entries.length > 0, 'expected at least one comparison entry');

  const slugs = new Set<string>();
  const competitors = new Set<string>();

  for (const entry of entries) {
    assertNonEmptyTrimmed(entry.slug, 'slug');
    assertNonEmptyTrimmed(entry.competitor, `${entry.slug}.competitor`);
    assert.ok(!slugs.has(entry.slug), `duplicate slug: ${entry.slug}`);
    assert.ok(!competitors.has(entry.competitor), `duplicate competitor: ${entry.competitor}`);
    slugs.add(entry.slug);
    competitors.add(entry.competitor);
    assert.equal(comparisonBySlug(entry.slug), entry, `${entry.slug}: lookup mismatch`);

    for (const field of ['what', 'title', 'metaDescription', 'intro'] as const) {
      assertNonEmptyTrimmed(entry[field].en, `${entry.slug}.${field}.en`);
      assertNonEmptyTrimmed(entry[field].es, `${entry.slug}.${field}.es`);
      assert.doesNotMatch(
        entry[field].es,
        VOSEO_PATTERN,
        `${entry.slug}.${field}.es uses rioplatense voseo`
      );
    }

    assert.ok(entry.rows.length > 0, `${entry.slug}: expected comparison rows`);
    for (const [index, row] of entry.rows.entries()) {
      assertNonEmptyTrimmed(row.feature.en, `${entry.slug}.rows[${index}].feature.en`);
      assertNonEmptyTrimmed(row.feature.es, `${entry.slug}.rows[${index}].feature.es`);
      assert.doesNotMatch(
        row.feature.es,
        VOSEO_PATTERN,
        `${entry.slug}.rows[${index}].feature.es uses rioplatense voseo`
      );
      assert.ok(VALID_VERDICTS.has(row.lingua), `${entry.slug}.rows[${index}].lingua invalid`);
      assert.ok(VALID_VERDICTS.has(row.other), `${entry.slug}.rows[${index}].other invalid`);

      for (const noteField of ['linguaNote', 'otherNote'] as const) {
        const note = row[noteField];
        if (note !== undefined) {
          assertNonEmptyTrimmed(note.en, `${entry.slug}.rows[${index}].${noteField}.en`);
          assertNonEmptyTrimmed(note.es, `${entry.slug}.rows[${index}].${noteField}.es`);
          assert.doesNotMatch(
            note.es,
            VOSEO_PATTERN,
            `${entry.slug}.rows[${index}].${noteField}.es uses rioplatense voseo`
          );
        }
      }
    }

    for (const listField of ['chooseOther', 'chooseLingua'] as const) {
      assert.ok(entry[listField].en.length > 0, `${entry.slug}.${listField}.en is empty`);
      assert.equal(
        entry[listField].en.length,
        entry[listField].es.length,
        `${entry.slug}.${listField}: EN/ES bullet count mismatch`
      );
      for (const [index, bullet] of entry[listField].en.entries()) {
        assertNonEmptyTrimmed(bullet, `${entry.slug}.${listField}.en[${index}]`);
      }
      for (const [index, bullet] of entry[listField].es.entries()) {
        assertNonEmptyTrimmed(bullet, `${entry.slug}.${listField}.es[${index}]`);
        assert.doesNotMatch(
          bullet,
          VOSEO_PATTERN,
          `${entry.slug}.${listField}.es[${index}] uses rioplatense voseo`
        );
      }
    }
  }

  assert.equal(comparisonBySlug('nonexistent-competitor'), undefined);
});

test('RunJS comparison covers every shipping JS/TS runtime mode and accurate Node version framing', () => {
  const runjs = comparisonBySlug('runjs');
  assert.ok(runjs, 'missing runjs comparison entry');

  const runtimeModes = parseRuntimeModes(read('src/shared/runtimeModes.ts'));
  const runtimeRow = runjs.rows.find((row) => /per-tab js\/ts runtimes/iu.test(row.feature.en));
  assert.ok(runtimeRow, 'runjs comparison is missing the Per-tab JS/TS runtimes row');
  assert.equal(runtimeRow.lingua, 'yes');
  assert.equal(runtimeRow.other, 'partial');
  assert.ok(runtimeRow.linguaNote, 'Per-tab JS/TS runtimes row must include linguaNote');
  assert.ok(runtimeRow.otherNote, 'Per-tab JS/TS runtimes row must include otherNote');

  for (const mode of runtimeModes) {
    if (mode === 'browser-preview') {
      assert.match(runtimeRow.linguaNote.en, /Browser preview/iu);
      assert.match(runtimeRow.linguaNote.es, /Vista previa del navegador/iu);
    } else {
      const pattern = new RegExp(`\\b${mode}\\b`, 'iu');
      assert.match(runtimeRow.linguaNote.en, pattern, `EN runtime note missing mode: ${mode}`);
      assert.match(runtimeRow.linguaNote.es, pattern, `ES runtime note missing mode: ${mode}`);
    }
  }
  assert.match(runtimeRow.otherNote.en, /Browser.*Node.*RunJS 4/iu);
  assert.match(runtimeRow.otherNote.es, /Navegador.*Node.*RunJS 4/iu);

  const ltsMajor = read('.nvmrc').trim();
  assert.match(ltsMajor, /^\d+$/u, '.nvmrc should contain a numeric Node major version');

  const nodeRow = runjs.rows.find((row) => /^Node\.js version\b/iu.test(row.feature.en));
  assert.ok(nodeRow, 'runjs comparison is missing the Node.js version row');
  assert.match(nodeRow.feature.en, /host vs bundled/iu);
  assert.match(nodeRow.feature.es, /equipo vs integrado/iu);
  assert.equal(nodeRow.lingua, 'partial');
  assert.equal(nodeRow.other, 'partial');
  assert.ok(nodeRow.linguaNote, 'Node.js version row must include linguaNote');
  assert.ok(nodeRow.otherNote, 'Node.js version row must include otherNote');

  assert.match(nodeRow.linguaNote.en, /\bdesktop\b/iu);
  assert.match(nodeRow.linguaNote.es, /\bdesktop\b/iu);
  assert.match(nodeRow.linguaNote.en, new RegExp(`Node ${ltsMajor}`, 'u'));
  assert.match(nodeRow.linguaNote.es, new RegExp(`Node ${ltsMajor}`, 'u'));
  assert.match(nodeRow.linguaNote.en, /installed|host/iu);
  assert.match(nodeRow.linguaNote.es, /instalado|host/iu);
  assert.doesNotMatch(nodeRow.linguaNote.en, /bundles?\s+Node|ships?\s+Node/iu);
  assert.doesNotMatch(nodeRow.linguaNote.es, /incluye\s+Node\s+integrado|empaqueta\s+Node/iu);
  assert.match(nodeRow.otherNote.en, /zero-setup\s+bundled\s+Node\s+24\b/iu);
  assert.match(nodeRow.otherNote.es, /Node\s+24\b.*integrado\s+sin\s+configuración/iu);

  const source = read('website/src/lib/comparisons.ts');
  const runjsStart = source.indexOf("slug: 'runjs'");
  const nextSlugStart = source.indexOf("slug: 'postman'", runjsStart);
  assert.ok(runjsStart >= 0 && nextSlugStart > runjsStart, 'could not isolate runjs block');
  const runjsBlock = source.slice(runjsStart, nextSlugStart);
  assert.match(
    runjsBlock,
    /\/\/[^\n]*RunJS[^\n]*\b\d{4}-\d{2}-\d{2}\b/u,
    'runjs block must include a YYYY-MM-DD verification date comment'
  );
});
