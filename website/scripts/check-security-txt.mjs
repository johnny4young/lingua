#!/usr/bin/env node

import { readFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const DEFAULT_FILE = resolve(__dirname, '../public/.well-known/security.txt');
const DEFAULT_CANONICAL = 'https://linguacode.dev/.well-known/security.txt';
const REQUIRED_EMAIL_CONTACT = 'mailto:security@linguacode.dev';
const DAY_MS = 24 * 60 * 60 * 1000;
const RFC3339_RE =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d+))?(Z|([+-])(\d{2}):(\d{2}))$/u;

/**
 * Parses an RFC 3339 timestamp without silent calendar rollover (rejects e.g. Feb 30).
 *
 * @param {string} value
 * @returns {number | null}
 */
function parseStrictRfc3339(value) {
  const match = value.match(RFC3339_RE);
  if (!match) {
    return null;
  }

  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = Number(match[6]);

  if (
    month < 1 ||
    month > 12 ||
    day < 1 ||
    day > 31 ||
    hour < 0 ||
    hour > 23 ||
    minute < 0 ||
    minute > 59 ||
    second < 0 ||
    second > 59
  ) {
    return null;
  }

  const checkDate = new Date(Date.UTC(year, month - 1, day));
  if (
    checkDate.getUTCFullYear() !== year ||
    checkDate.getUTCMonth() !== month - 1 ||
    checkDate.getUTCDate() !== day
  ) {
    return null;
  }

  if (match[8] !== 'Z') {
    const tzHour = Number(match[10]);
    const tzMinute = Number(match[11]);
    if (tzHour < 0 || tzHour > 23 || tzMinute < 0 || tzMinute > 59) {
      return null;
    }
  }

  const epochMs = Date.parse(value);
  return Number.isFinite(epochMs) ? epochMs : null;
}

/**
 * @typedef {{
 *   fields: Map<string, string[]>;
 *   invalidLines: Array<{ lineNumber: number; line: string }>;
 * }} ParsedSecurityTxt
 */

/**
 * @typedef {{
 *   nowMs?: number;
 *   minLeadDays?: number;
 *   maxHorizonDays?: number;
 *   expectedCanonical?: string;
 * }} EvaluateSecurityTxtOptions
 */

/**
 * @typedef {{
 *   ok: boolean;
 *   errors: string[];
 *   parsed: ParsedSecurityTxt;
 * }} SecurityTxtEvaluation
 */

/**
 * Parses an RFC 9116 security.txt body into normalized lowercase field lists.
 *
 * @param {string} text
 * @returns {ParsedSecurityTxt}
 */
export function parseSecurityTxt(text) {
  /** @type {Map<string, string[]>} */
  const fields = new Map();
  /** @type {Array<{ lineNumber: number; line: string }>} */
  const invalidLines = [];

  const lines = text.replace(/^\uFEFF/u, '').split(/\r?\n/u);
  for (let index = 0; index < lines.length; index += 1) {
    const rawLine = lines[index] ?? '';
    const trimmed = rawLine.trim();
    if (trimmed === '' || trimmed.startsWith('#')) {
      continue;
    }

    const match = rawLine.match(/^([A-Za-z][A-Za-z0-9-]*):\s*(.+?)\s*$/u);
    if (!match) {
      invalidLines.push({ lineNumber: index + 1, line: rawLine });
      continue;
    }

    const key = (match[1] ?? '').toLowerCase();
    const value = match[2] ?? '';
    const existing = fields.get(key);
    if (existing) {
      existing.push(value);
    } else {
      fields.set(key, [value]);
    }
  }

  return { fields, invalidLines };
}

/**
 * Validates that a string is a valid URI with one of the allowed protocols.
 *
 * @param {string} value
 * @param {readonly string[]} allowedProtocols
 * @returns {boolean}
 */
function isValidUri(value, allowedProtocols) {
  try {
    const parsed = new URL(value);
    if (!allowedProtocols.includes(parsed.protocol)) {
      return false;
    }
    if (parsed.protocol === 'mailto:') {
      return /^[^@\s]+@[^@\s]+\.[^@\s]+$/u.test(parsed.pathname);
    }
    return Boolean(parsed.hostname);
  } catch {
    return false;
  }
}

/**
 * Evaluates a security.txt document against RFC 9116 structure and expiry rules.
 *
 * @param {string} text
 * @param {EvaluateSecurityTxtOptions} [options]
 * @returns {SecurityTxtEvaluation}
 */
export function evaluateSecurityTxt(text, options = {}) {
  const {
    nowMs = Date.now(),
    minLeadDays = 30,
    maxHorizonDays = 366,
    expectedCanonical = DEFAULT_CANONICAL,
  } = options;

  const parsed = parseSecurityTxt(text);
  /** @type {string[]} */
  const errors = [];

  if (parsed.fields.size === 0 && parsed.invalidLines.length === 0) {
    errors.push('security.txt is empty (no fields found).');
    return { ok: false, errors, parsed };
  }

  for (const invalid of parsed.invalidLines) {
    errors.push(`Line ${invalid.lineNumber}: invalid field syntax "${invalid.line}".`);
  }

  const contacts = parsed.fields.get('contact') ?? [];
  if (contacts.length === 0) {
    errors.push('Missing required Contact field.');
  } else {
    for (const contact of contacts) {
      if (!isValidUri(contact, ['mailto:', 'https:'])) {
        errors.push(`Invalid Contact URI: "${contact}" (expected mailto: or https://).`);
      }
    }
    if (!contacts.some((c) => c.toLowerCase() === REQUIRED_EMAIL_CONTACT)) {
      errors.push(`Contact must include ${REQUIRED_EMAIL_CONTACT}.`);
    }
  }

  const expiresValues = parsed.fields.get('expires') ?? [];
  if (expiresValues.length === 0) {
    errors.push('Missing required Expires field.');
  } else if (expiresValues.length > 1) {
    errors.push(`Expected exactly one Expires field, found ${expiresValues.length}.`);
  } else {
    const expiresRaw = expiresValues[0] ?? '';
    const expiresMs = parseStrictRfc3339(expiresRaw);
    if (expiresMs === null) {
      errors.push(
        `Invalid Expires timestamp "${expiresRaw}" (expected valid RFC 3339 / ISO 8601 calendar date with timezone).`
      );
    } else {
      const remainingDays = (expiresMs - nowMs) / DAY_MS;
      if (remainingDays <= 0) {
        errors.push(`Expires (${expiresRaw}) is already in the past.`);
      } else if (remainingDays <= minLeadDays) {
        errors.push(
          `Expires (${expiresRaw}) is within the ${minLeadDays}-day renewal lead window (${remainingDays.toFixed(1)} days remaining).`
        );
      } else if (remainingDays > maxHorizonDays) {
        errors.push(
          `Expires (${expiresRaw}) exceeds the RFC 9116 ${maxHorizonDays}-day horizon (${remainingDays.toFixed(1)} days out).`
        );
      }
    }
  }

  const canonicals = parsed.fields.get('canonical') ?? [];
  if (canonicals.length === 0) {
    errors.push('Missing required Canonical field.');
  } else {
    for (const canonical of canonicals) {
      if (!isValidUri(canonical, ['https:'])) {
        errors.push(`Invalid Canonical URI "${canonical}" (must use https://).`);
      }
    }
    if (!canonicals.includes(expectedCanonical)) {
      errors.push(`Canonical must include ${expectedCanonical}.`);
    }
  }

  const policies = parsed.fields.get('policy') ?? [];
  if (policies.length === 0) {
    errors.push('Missing required Policy field.');
  } else {
    for (const policy of policies) {
      if (!isValidUri(policy, ['https:'])) {
        errors.push(`Invalid Policy URI "${policy}" (must use https://).`);
      }
    }
  }

  const languageValues = parsed.fields.get('preferred-languages') ?? [];
  if (languageValues.length === 0) {
    errors.push('Missing required Preferred-Languages field.');
  } else if (languageValues.length > 1) {
    errors.push(`Expected at most one Preferred-Languages field, found ${languageValues.length}.`);
  } else {
    const langs = new Set(
      (languageValues[0] ?? '')
        .split(',')
        .map((lang) => lang.trim().toLowerCase())
        .filter(Boolean)
    );
    for (const requiredLang of ['en', 'es']) {
      if (!langs.has(requiredLang)) {
        errors.push(`Preferred-Languages must include "${requiredLang}".`);
      }
    }
  }

  return { ok: errors.length === 0, errors, parsed };
}

/**
 * CLI entrypoint for validating security.txt in CI and local checks.
 *
 * @param {string[]} [argv]
 * @returns {Promise<number>}
 */
export async function main(argv = process.argv.slice(2)) {
  let filePath = DEFAULT_FILE;
  let nowMs = Date.now();
  let minLeadDays = 30;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') {
      console.log(
        'Usage: node scripts/check-security-txt.mjs [--file <path>] [--now <iso>] [--min-lead-days <days>]'
      );
      return 0;
    }
    if (arg === '--file' && argv[i + 1]) {
      filePath = resolve(argv[i + 1]);
      i += 1;
    } else if (arg === '--now' && argv[i + 1]) {
      const parsedNow = Date.parse(argv[i + 1]);
      if (!Number.isFinite(parsedNow)) {
        console.error(`[security.txt] Invalid --now timestamp: ${argv[i + 1]}`);
        return 1;
      }
      nowMs = parsedNow;
      i += 1;
    } else if (arg === '--min-lead-days' && argv[i + 1]) {
      const parsedDays = Number(argv[i + 1]);
      if (!Number.isFinite(parsedDays) || parsedDays < 0) {
        console.error(`[security.txt] Invalid --min-lead-days value: ${argv[i + 1]}`);
        return 1;
      }
      minLeadDays = parsedDays;
      i += 1;
    } else {
      console.error(`[security.txt] Unknown or incomplete argument: ${arg}`);
      return 1;
    }
  }

  let raw;
  try {
    raw = await readFile(filePath, 'utf8');
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error(`[security.txt] Cannot read ${filePath}: ${message}`);
    return 1;
  }

  const result = evaluateSecurityTxt(raw, { nowMs, minLeadDays });
  if (!result.ok) {
    console.error(`[security.txt] Validation failed for ${filePath}:`);
    for (const err of result.errors) {
      console.error(`  - ${err}`);
    }
    return 1;
  }

  const expires = result.parsed.fields.get('expires')?.[0] ?? 'unknown';
  console.log(`[security.txt] Valid (${filePath}, Expires: ${expires}).`);
  return 0;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const exitCode = await main();
  process.exit(exitCode);
}
