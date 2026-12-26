import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const here = dirname(fileURLToPath(import.meta.url));
const migrationPage = await readFile(
  resolve(here, '../src/components/ValTownMigrationPage.astro'),
  'utf8'
);
const compareIndex = await readFile(
  resolve(here, '../src/pages/compare/index.astro'),
  'utf8'
);

const esStart = migrationPage.indexOf("locale === 'es'");
const enStart = migrationPage.indexOf("title: 'Coming from Val Town?");
assert.ok(esStart !== -1 && enStart !== -1 && enStart > esStart, 'Expected ES and EN copy sections');

const esSection = migrationPage.slice(esStart, enStart);
const enSection = migrationPage.slice(enStart, migrationPage.indexOf('const snippet ='));

test('English migration page accurately documents Deno tab sandbox, template permissions, Bun caveat, and esm.town imports', () => {
  assert.doesNotMatch(
    enSection,
    /Lingua runs your TypeScript and JavaScript vals locally with Deno or Bun/iu
  );
  assert.match(enSection, /--allow-net=127\.0\.0\.1/u);
  assert.match(enSection, /--allow-env=PORT/u);
  assert.match(enSection, /deno task start/u);
  assert.match(enSection, /sandbox/iu);
  assert.match(enSection, /Bun/u);
  assert.match(enSection, /no (?:built-in )?permission sandbox|without a permission sandbox/iu);
  assert.match(enSection, /esm\.town/u);
  assert.match(enSection, /--allow-import/u);
  assert.match(enSection, /npm:|jsr:/u);
  // Row 2 (Environment variables) must not claim per-tab Environment panel works in standalone Deno tabs
  assert.doesNotMatch(enSection, /Per-tab \/ per-project Environment panel/iu);
});

test('Spanish migration page accurately documents Deno tab sandbox, template permissions, Bun caveat, esm.town imports, and uses neutral tuteo', () => {
  assert.doesNotMatch(
    esSection,
    /Lingua ejecuta tus vals TypeScript y JavaScript localmente con Deno o Bun/iu
  );
  assert.match(esSection, /--allow-net=127\.0\.0\.1/u);
  assert.match(esSection, /--allow-env=PORT/u);
  assert.match(esSection, /deno task start/u);
  assert.match(esSection, /aislad|sandbox/iu);
  assert.match(esSection, /Bun/u);
  assert.match(esSection, /sin sandbox de permisos|no tiene sandbox de permisos/iu);
  assert.match(esSection, /esm\.town/u);
  assert.match(esSection, /--allow-import/u);
  assert.match(esSection, /npm:|jsr:/u);
  assert.doesNotMatch(esSection, /Panel de Entorno por pestaña\/proyecto/iu);
  // Neutral Latin American Spanish tuteo (no Rioplatense voseo)
  assert.doesNotMatch(esSection, /\b(?:vos|podés|tenés|querés|necesitás|pegá|copiá|elegí|probá|usá|ejecutá|migrá)\b/iu);
});

test('compare index Val Town card frames migration accurately in EN and ES', () => {
  assert.match(compareIndex, /Val Town/u);
  assert.doesNotMatch(
    compareIndex,
    /y ejecutarlos localmente en Deno sin cuenta/iu
  );
  assert.match(compareIndex, /deno task start|plantilla|HTTP val/iu);
  assert.doesNotMatch(
    compareIndex,
    /\b(?:vos|podés|tenés|querés|necesitás|pegá|copiá|elegí|probá|usá|ejecutá|migrá)\b/iu
  );
});
