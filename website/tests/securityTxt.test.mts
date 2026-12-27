import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

import { evaluateSecurityTxt, parseSecurityTxt } from '../scripts/check-security-txt.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const SECURITY_TXT_PATH = resolve(here, '../public/.well-known/security.txt');
const CHECK_SCRIPT_PATH = resolve(here, '../scripts/check-security-txt.mjs');
const NOW_MS = Date.parse('2026-12-27T00:00:00Z');
const DAY_MS = 24 * 60 * 60 * 1000;

function validSecurityTxt(overrides: Partial<Record<string, string | null>> = {}): string {
  const fields: Array<[string, string | null]> = [
    ['Contact', overrides.Contact !== undefined ? overrides.Contact : 'mailto:security@linguacode.dev'],
    ['Contact', 'https://github.com/johnny4young/lingua/security/advisories/new'],
    ['Expires', overrides.Expires !== undefined ? overrides.Expires : '2027-12-20T00:00:00Z'],
    ['Preferred-Languages', overrides['Preferred-Languages'] !== undefined ? overrides['Preferred-Languages'] : 'en, es'],
    ['Canonical', overrides.Canonical !== undefined ? overrides.Canonical : 'https://linguacode.dev/.well-known/security.txt'],
    ['Policy', overrides.Policy !== undefined ? overrides.Policy : 'https://linguacode.dev/security'],
  ];

  return fields
    .filter(([, value]) => value !== null)
    .map(([key, value]) => `${key}: ${value}`)
    .join('\n')
    .concat('\n');
}

test('parseSecurityTxt ignores comments and blank lines and rejects malformed lines', () => {
  const parsed = parseSecurityTxt(
    '# RFC 9116\n\nContact: mailto:security@linguacode.dev\nCanonical: https://linguacode.dev/.well-known/security.txt\n'
  );
  assert.deepEqual(parsed.invalidLines, []);
  assert.deepEqual(parsed.fields.get('contact'), ['mailto:security@linguacode.dev']);
  assert.deepEqual(parsed.fields.get('canonical'), ['https://linguacode.dev/.well-known/security.txt']);

  const malformed = parseSecurityTxt('not-a-valid-header\nContact: mailto:security@linguacode.dev\n');
  assert.equal(malformed.invalidLines.length, 1);
});

test('evaluateSecurityTxt accepts a valid RFC 9116 file inside the freshness window', () => {
  const result = evaluateSecurityTxt(validSecurityTxt(), { nowMs: NOW_MS });
  assert.equal(result.ok, true, result.errors.join('; '));
  assert.deepEqual(result.errors, []);
});

test('evaluateSecurityTxt fails on empty input', () => {
  const result = evaluateSecurityTxt('   \n# only a comment\n', { nowMs: NOW_MS });
  assert.equal(result.ok, false);
  assert.ok(result.errors.length > 0);
});

test('evaluateSecurityTxt validates Contact URIs and requires security@linguacode.dev', () => {
  const missingContact = evaluateSecurityTxt(
    validSecurityTxt({ Contact: null }).replace(/Contact:.*\n/g, ''),
    { nowMs: NOW_MS }
  );
  assert.equal(missingContact.ok, false);

  const nonUriContact = evaluateSecurityTxt(
    validSecurityTxt({ Contact: 'security@linguacode.dev' }),
    { nowMs: NOW_MS }
  );
  assert.equal(nonUriContact.ok, false);

  const missingSecurityEmail = evaluateSecurityTxt(
    validSecurityTxt({ Contact: 'mailto:other@linguacode.dev' }),
    { nowMs: NOW_MS }
  );
  assert.equal(missingSecurityEmail.ok, false);
});

test('evaluateSecurityTxt enforces RFC 3339 Expires format, 30-day lead time, and 366-day max horizon', () => {
  const missingExpires = evaluateSecurityTxt(validSecurityTxt({ Expires: null }), { nowMs: NOW_MS });
  assert.equal(missingExpires.ok, false);

  const duplicateExpires = evaluateSecurityTxt(
    `${validSecurityTxt()}Expires: 2027-12-21T00:00:00Z\n`,
    { nowMs: NOW_MS }
  );
  assert.equal(duplicateExpires.ok, false);

  const noTimezone = evaluateSecurityTxt(
    validSecurityTxt({ Expires: '2027-12-20T00:00:00' }),
    { nowMs: NOW_MS }
  );
  assert.equal(noTimezone.ok, false);

  const expired = evaluateSecurityTxt(
    validSecurityTxt({ Expires: new Date(NOW_MS - DAY_MS).toISOString() }),
    { nowMs: NOW_MS }
  );
  assert.equal(expired.ok, false);

  const withinLeadWindow = evaluateSecurityTxt(
    validSecurityTxt({ Expires: new Date(NOW_MS + 29 * DAY_MS).toISOString() }),
    { nowMs: NOW_MS }
  );
  assert.equal(withinLeadWindow.ok, false);

  const justOutsideLeadWindow = evaluateSecurityTxt(
    validSecurityTxt({ Expires: new Date(NOW_MS + 31 * DAY_MS).toISOString() }),
    { nowMs: NOW_MS }
  );
  assert.equal(justOutsideLeadWindow.ok, true, justOutsideLeadWindow.errors.join('; '));

  const beyondMaxHorizon = evaluateSecurityTxt(
    validSecurityTxt({ Expires: new Date(NOW_MS + 367 * DAY_MS).toISOString() }),
    { nowMs: NOW_MS }
  );
  assert.equal(beyondMaxHorizon.ok, false);

  for (const impossibleDate of [
    '2027-02-30T00:00:00Z',
    '2027-02-29T00:00:00Z',
    '2027-13-01T00:00:00Z',
    '2027-04-31T00:00:00Z',
    '2027-12-20T25:00:00Z',
    '2027-12-20T00:60:00Z',
    '2027-12-20T00:00:00+25:00',
  ]) {
    const invalidCalendar = evaluateSecurityTxt(
      validSecurityTxt({ Expires: impossibleDate }),
      { nowMs: NOW_MS }
    );
    assert.equal(invalidCalendar.ok, false, `must reject impossible timestamp ${impossibleDate}`);
  }
});

test('evaluateSecurityTxt validates Canonical, Policy, and Preferred-Languages', () => {
  const missingCanonical = evaluateSecurityTxt(validSecurityTxt({ Canonical: null }), { nowMs: NOW_MS });
  assert.equal(missingCanonical.ok, false);

  const wrongHostCanonical = evaluateSecurityTxt(
    validSecurityTxt({ Canonical: 'https://example.com/.well-known/security.txt' }),
    { nowMs: NOW_MS }
  );
  assert.equal(wrongHostCanonical.ok, false);

  const httpCanonical = evaluateSecurityTxt(
    validSecurityTxt({ Canonical: 'http://linguacode.dev/.well-known/security.txt' }),
    { nowMs: NOW_MS }
  );
  assert.equal(httpCanonical.ok, false);

  const missingPolicy = evaluateSecurityTxt(validSecurityTxt({ Policy: null }), { nowMs: NOW_MS });
  assert.equal(missingPolicy.ok, false);

  const httpPolicy = evaluateSecurityTxt(
    validSecurityTxt({ Policy: 'http://linguacode.dev/security' }),
    { nowMs: NOW_MS }
  );
  assert.equal(httpPolicy.ok, false);

  const missingSpanish = evaluateSecurityTxt(
    validSecurityTxt({ 'Preferred-Languages': 'en' }),
    { nowMs: NOW_MS }
  );
  assert.equal(missingSpanish.ok, false);

  const missingEnglish = evaluateSecurityTxt(
    validSecurityTxt({ 'Preferred-Languages': 'es' }),
    { nowMs: NOW_MS }
  );
  assert.equal(missingEnglish.ok, false);

  const duplicatePreferredLanguages = evaluateSecurityTxt(
    `${validSecurityTxt({ 'Preferred-Languages': 'en' })}Preferred-Languages: es\n`,
    { nowMs: NOW_MS }
  );
  assert.equal(duplicatePreferredLanguages.ok, false);
});

test('published website/public/.well-known/security.txt passes live RFC 9116 validation', async () => {
  const raw = await readFile(SECURITY_TXT_PATH, 'utf8');
  const result = evaluateSecurityTxt(raw, { nowMs: Date.now() });
  assert.equal(result.ok, true, result.errors.join('\n'));
});

test('check-security-txt.mjs CLI exits 0 for default file and non-zero for empty or missing files', () => {
  const okRun = spawnSync(process.execPath, [CHECK_SCRIPT_PATH], { encoding: 'utf8' });
  assert.equal(okRun.status, 0, okRun.stderr);
  assert.match(okRun.stdout, /\[security\.txt\] Valid/u);

  const tempDir = mkdtempSync(join(tmpdir(), 'lingua-security-txt-'));
  try {
    const emptyPath = join(tempDir, 'empty.txt');
    writeFileSync(emptyPath, '', 'utf8');
    const emptyRun = spawnSync(process.execPath, [CHECK_SCRIPT_PATH, '--file', emptyPath], {
      encoding: 'utf8',
    });
    assert.notEqual(emptyRun.status, 0);
    assert.match(emptyRun.stderr, /empty/iu);

    const missingRun = spawnSync(
      process.execPath,
      [CHECK_SCRIPT_PATH, '--file', join(tempDir, 'does-not-exist.txt')],
      { encoding: 'utf8' }
    );
    assert.notEqual(missingRun.status, 0);
    assert.match(missingRun.stderr, /Cannot read/u);
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
});
