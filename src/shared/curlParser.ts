/**
 * Canonical cURL command tokenizer and parser shared across HTTP Workspace,
 * Import Preview, Smart Paste, and cURL-to-Code. Pure and DOM-free.
 */

import type { ImporterLossyWarning } from './importers/types';

interface CurlHeaderEntry {
  readonly name: string;
  readonly value: string;
}

interface CurlBasicAuth {
  readonly user: string;
  readonly password: string;
}

type CurlBodySource = 'data' | 'json' | 'none';

interface ParsedCurlCoreCommand {
  readonly url: string;
  readonly method: string;
  /** The method cURL would use without `-X`. */
  readonly impliedMethod: string;
  readonly headerList: readonly CurlHeaderEntry[];
  readonly headers: Readonly<Record<string, string>>;
  readonly body: string | null;
  readonly bodySource: CurlBodySource;
  readonly basicAuth: CurlBasicAuth | null;
  readonly basicAuthFlags: readonly string[];
  readonly followRedirects: boolean;
  readonly userAgent: string | null;
  readonly cookie: string | null;
  readonly cookieFlags: readonly string[];
  readonly fileBodyFlags: readonly string[];
  readonly ignoredFlags: readonly string[];
  readonly lossyWarnings: readonly ImporterLossyWarning[];
  readonly warnings: readonly string[];
}

type ParseCurlCoreError = 'empty' | 'notCurl' | 'parseFailure' | 'missingUrl';

type ParseCurlCoreResult =
  | { readonly ok: true; readonly command: ParsedCurlCoreCommand }
  | {
      readonly ok: false;
      readonly error: ParseCurlCoreError;
      readonly message?: string;
      readonly fileBodyFlags?: readonly string[];
    };

interface ParseCurlCoreOptions {
  /** Require a leading `curl` token (case-insensitive). Defaults to false. */
  readonly requireLeadingCurl?: boolean;
}

const SHORT_BOOLEAN_FLAGS = new Set([
  'i',
  'v',
  's',
  'S',
  'L',
  'f',
  'k',
  'I',
  'G',
  'N',
  'g',
  '4',
  '6',
  'q',
  'R',
  'J',
  'O',
  'n',
]);

const LONG_BOOLEAN_FLAGS = new Set([
  '--include',
  '--verbose',
  '--silent',
  '--show-error',
  '--location',
  '--location-trusted',
  '--fail',
  '--fail-with-body',
  '--insecure',
  '--head',
  '--get',
  '--compressed',
  '--no-buffer',
  '--globoff',
  '--ipv4',
  '--ipv6',
  '--http1.1',
  '--http2',
  '--http3',
  '--disable',
  '--remote-time',
  '--remote-header-name',
  '--remote-name',
  '--netrc',
  '--raw',
  '--tr-encoding',
  '--tcp-nodelay',
  '--no-keepalive',
  '--ssl',
  '--ssl-reqd',
  '--tlsv1',
  '--tlsv1.2',
  '--tlsv1.3',
  '--basic',
]);

const SHORT_SUPPORTED_VALUE_FLAGS = new Set(['X', 'H', 'd', 'u', 'A', 'b']);

const SHORT_IGNORED_VALUE_FLAGS = new Set([
  'x',
  'e',
  'm',
  'o',
  'F',
  'c',
  'w',
  'E',
  'T',
  'U',
  'D',
  'K',
  'C',
  'r',
  'z',
  'P',
  'Q',
  't',
  'y',
  'Y',
]);

const LONG_SUPPORTED_VALUE_FLAGS = new Set([
  '--request',
  '--header',
  '--data',
  '--data-ascii',
  '--data-raw',
  '--data-binary',
  '--data-urlencode',
  '--json',
  '--user',
  '--user-agent',
  '--cookie',
  '--url',
]);

const LONG_IGNORED_VALUE_FLAGS = new Set([
  '--proxy',
  '--referer',
  '--max-time',
  '--connect-timeout',
  '--retry',
  '--retry-delay',
  '--output',
  '--form',
  '--form-string',
  '--cookie-jar',
  '--write-out',
  '--cacert',
  '--cert',
  '--key',
  '--resolve',
  '--interface',
  '--limit-rate',
  '--upload-file',
  '--proxy-user',
  '--oauth2-bearer',
  '--dump-header',
  '--config',
  '--unix-socket',
  '--abstract-unix-socket',
  '--pass',
  '--proxy-pass',
  '--proxy-header',
  '--socks4',
  '--socks4a',
  '--socks5',
  '--socks5-hostname',
  '--noproxy',
  '--connect-to',
  '--doh-url',
  '--netrc-file',
  '--trace',
  '--trace-ascii',
  '--proxy-cacert',
  '--proxy-cert',
  '--proxy-key',
  '--pinnedpubkey',
  '--max-redirs',
  '--retry-max-time',
  '--aws-sigv4',
  '--alt-svc',
  '--capath',
  '--cert-type',
  '--ciphers',
  '--continue-at',
  '--create-file-mode',
  '--crlfile',
  '--curves',
  '--delegation',
  '--dns-interface',
  '--dns-ipv4-addr',
  '--dns-ipv6-addr',
  '--dns-servers',
  '--ech',
  '--egd-file',
  '--engine',
  '--etag-compare',
  '--etag-save',
  '--expect100-timeout',
  '--ftp-account',
  '--ftp-alternative-to-user',
  '--ftp-method',
  '--ftp-port',
  '--ftp-ssl-ccc-mode',
  '--happy-eyeballs-timeout-ms',
  '--haproxy-clientip',
  '--hostpubmd5',
  '--hostpubsha256',
  '--hsts',
  '--ip-tos',
  '--ipfs-gateway',
  '--keepalive-cnt',
  '--keepalive-time',
  '--key-type',
  '--krb',
  '--libcurl',
  '--local-port',
  '--login-options',
  '--mail-auth',
  '--mail-from',
  '--mail-rcpt',
  '--max-filesize',
  '--output-dir',
  '--parallel-max',
  '--preproxy',
  '--proto',
  '--proto-default',
  '--proto-redir',
  '--proxy-capath',
  '--proxy-cert-type',
  '--proxy-ciphers',
  '--proxy-crlfile',
  '--proxy-key-type',
  '--proxy-pinnedpubkey',
  '--proxy-service-name',
  '--proxy-tls13-ciphers',
  '--proxy-tlsauthtype',
  '--proxy-tlspassword',
  '--proxy-tlsuser',
  '--proxy1.0',
  '--pubkey',
  '--quote',
  '--random-file',
  '--range',
  '--rate',
  '--request-target',
  '--sasl-authzid',
  '--service-name',
  '--socks5-gssapi-service',
  '--speed-limit',
  '--speed-time',
  '--stderr',
  '--telnet-option',
  '--tftp-blksize',
  '--time-cond',
  '--tls-max',
  '--tls13-ciphers',
  '--tlsauthtype',
  '--tlspassword',
  '--tlsuser',
  '--trace-config',
  '--url-query',
  '--variable',
  '--vlan-priority',
]);

const LOSSY_WARNING_BY_FLAG: Readonly<Record<string, ImporterLossyWarning>> = {
  '-F': 'curl-multipart-form',
  '--form': 'curl-multipart-form',
  '--form-string': 'curl-multipart-form',
  '-c': 'curl-cookie-write',
  '--cookie-jar': 'curl-cookie-write',
  '-o': 'curl-output-file',
  '--output': 'curl-output-file',
};

function addUnique<T>(list: T[], seen: Set<T>, item: T): void {
  if (!seen.has(item)) {
    seen.add(item);
    list.push(item);
  }
}

function hasHeader(list: readonly CurlHeaderEntry[], name: string): boolean {
  const lower = name.toLowerCase();
  return list.some((entry) => entry.name.toLowerCase() === lower);
}

function looksLikeUrl(token: string): boolean {
  if (token.length === 0 || /\s/.test(token)) return false;
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(token)) return true;
  if (token.startsWith('/') || token.startsWith('.')) return false;
  if (/^localhost(?::\d+)?(?:\/|$)/i.test(token)) return true;
  return /^[a-z0-9-]+(?:\.[a-z0-9-]+)+(?::\d+)?(?:[/?#].*)?$/i.test(token);
}

/**
 * Percent-encode a `--data-urlencode` argument per cURL's rules:
 * `name=value` encodes only value; `=value` keeps leading `=`; bare encodes all.
 */
function urlEncodeDataPiece(piece: string): string {
  if (piece.startsWith('=')) {
    return `=${encodeURIComponent(piece.slice(1))}`;
  }
  const eq = piece.indexOf('=');
  if (eq > 0) {
    return `${piece.slice(0, eq)}=${encodeURIComponent(piece.slice(eq + 1))}`;
  }
  return encodeURIComponent(piece);
}

function skipLineContinuation(input: string, index: number): number {
  const next = input[index + 1];
  const after = input[index + 2];
  if ((next === '\r' && after === '\n') || (next === '\n' && after === '\r')) {
    return index + 3;
  }
  return index + 2;
}

function decodeAnsiCEscape(
  input: string,
  backslashIndex: number
): { text: string; nextIndex: number } {
  const esc = input[backslashIndex + 1];
  if (esc === undefined) {
    return { text: '\\', nextIndex: backslashIndex + 1 };
  }
  switch (esc) {
    case "'":
      return { text: "'", nextIndex: backslashIndex + 2 };
    case '"':
      return { text: '"', nextIndex: backslashIndex + 2 };
    case '\\':
      return { text: '\\', nextIndex: backslashIndex + 2 };
    case 'n':
      return { text: '\n', nextIndex: backslashIndex + 2 };
    case 'r':
      return { text: '\r', nextIndex: backslashIndex + 2 };
    case 't':
      return { text: '\t', nextIndex: backslashIndex + 2 };
    case 'a':
      return { text: '\u0007', nextIndex: backslashIndex + 2 };
    case 'b':
      return { text: '\b', nextIndex: backslashIndex + 2 };
    case 'e':
    case 'E':
      return { text: '\u001b', nextIndex: backslashIndex + 2 };
    case 'f':
      return { text: '\f', nextIndex: backslashIndex + 2 };
    case 'v':
      return { text: '\v', nextIndex: backslashIndex + 2 };
    case '0':
    case '1':
    case '2':
    case '3':
    case '4':
    case '5':
    case '6':
    case '7': {
      const match = /^[0-7]{1,3}/.exec(input.slice(backslashIndex + 1));
      const octal = match?.[0] ?? esc;
      return {
        text: String.fromCharCode(Number.parseInt(octal, 8) & 0xff),
        nextIndex: backslashIndex + 1 + octal.length,
      };
    }
    case 'x': {
      const match = /^[0-9a-fA-F]{1,2}/.exec(input.slice(backslashIndex + 2));
      if (!match) return { text: '\\x', nextIndex: backslashIndex + 2 };
      return {
        text: String.fromCharCode(Number.parseInt(match[0], 16)),
        nextIndex: backslashIndex + 2 + match[0].length,
      };
    }
    case 'u': {
      const match = /^[0-9a-fA-F]{1,4}/.exec(input.slice(backslashIndex + 2));
      if (!match) return { text: '\\u', nextIndex: backslashIndex + 2 };
      return {
        text: String.fromCodePoint(Number.parseInt(match[0], 16)),
        nextIndex: backslashIndex + 2 + match[0].length,
      };
    }
    case 'U': {
      const match = /^[0-9a-fA-F]{1,8}/.exec(input.slice(backslashIndex + 2));
      if (!match) return { text: '\\U', nextIndex: backslashIndex + 2 };
      const codePoint = Number.parseInt(match[0], 16);
      if (codePoint > 0x10ffff) {
        return { text: `\\U${match[0]}`, nextIndex: backslashIndex + 2 + match[0].length };
      }
      return {
        text: String.fromCodePoint(codePoint),
        nextIndex: backslashIndex + 2 + match[0].length,
      };
    }
    default:
      return { text: `\\${esc}`, nextIndex: backslashIndex + 2 };
  }
}

function tokenizeCurl(input: string): string[] {
  const tokens: string[] = [];
  let current = '';
  let currentHasToken = false;
  let quote: '"' | "'" | "$'" | null = null;
  let i = 0;
  const len = input.length;

  const flush = () => {
    if (currentHasToken) {
      tokens.push(current);
      current = '';
      currentHasToken = false;
    }
  };

  while (i < len) {
    const char = input[i] ?? '';
    if (quote === null) {
      if (char === '\\' && (input[i + 1] === '\n' || input[i + 1] === '\r')) {
        i = skipLineContinuation(input, i);
        continue;
      }
      if (char === '\\' && i + 1 < len) {
        current += input[i + 1];
        currentHasToken = true;
        i += 2;
        continue;
      }
      if (char === '$' && input[i + 1] === "'") {
        currentHasToken = true;
        quote = "$'";
        i += 2;
        continue;
      }
      if (char === '"' || char === "'") {
        currentHasToken = true;
        quote = char;
        i += 1;
        continue;
      }
      if (/\s/.test(char)) {
        flush();
        i += 1;
        continue;
      }
      current += char;
      currentHasToken = true;
      i += 1;
      continue;
    }

    if (quote === '"') {
      if (char === '\\' && (input[i + 1] === '\n' || input[i + 1] === '\r')) {
        i = skipLineContinuation(input, i);
        continue;
      }
      if (char === '\\' && i + 1 < len) {
        const next = input[i + 1];
        if (next === '"' || next === '\\' || next === '$' || next === '`') {
          current += next;
          currentHasToken = true;
          i += 2;
          continue;
        }
        current += char + (next ?? '');
        currentHasToken = true;
        i += 2;
        continue;
      }
      if (char === '"') {
        quote = null;
        i += 1;
        continue;
      }
      current += char;
      currentHasToken = true;
      i += 1;
      continue;
    }

    if (quote === "$'") {
      if (char === '\\') {
        const decoded = decodeAnsiCEscape(input, i);
        current += decoded.text;
        currentHasToken = true;
        i = decoded.nextIndex;
        continue;
      }
      if (char === "'") {
        quote = null;
        i += 1;
        continue;
      }
      current += char;
      currentHasToken = true;
      i += 1;
      continue;
    }

    // Single quotes preserve every character verbatim until the closing quote.
    if (char === "'") {
      quote = null;
      i += 1;
      continue;
    }
    current += char;
    currentHasToken = true;
    i += 1;
  }

  if (quote !== null) {
    throw new Error(`Unclosed ${quote === '"' ? 'double' : 'single'} quote`);
  }

  flush();
  return tokens;
}

interface BodyPiece {
  readonly value: string;
  readonly joinWithAmp: boolean;
}

/**
 * Parse a cURL invocation into its canonical structured representation.
 * No byte cap is enforced here; callers with stricter limits enforce their own.
 */
export function parseCurlCore(
  input: string,
  options: ParseCurlCoreOptions = {}
): ParseCurlCoreResult {
  if (typeof input !== 'string') {
    return { ok: false, error: 'empty' };
  }
  const trimmed = input.trim();
  if (trimmed.length === 0) {
    return { ok: false, error: 'empty' };
  }
  if (options.requireLeadingCurl && !/^curl(?:\s|\\|$)/i.test(trimmed)) {
    return { ok: false, error: 'notCurl' };
  }

  let tokens: string[];
  try {
    tokens = tokenizeCurl(trimmed);
  } catch (error) {
    return {
      ok: false,
      error: 'parseFailure',
      message: error instanceof Error ? error.message : String(error),
    };
  }

  if (tokens.length === 0) {
    return { ok: false, error: 'empty' };
  }

  if (tokens[0]?.toLowerCase() === 'curl') {
    tokens.shift();
  } else if (options.requireLeadingCurl) {
    return { ok: false, error: 'notCurl' };
  }

  const headerList: CurlHeaderEntry[] = [];
  const headers: Record<string, string> = {};
  const bodyPieces: BodyPiece[] = [];
  const warnings: string[] = [];
  const ignoredFlags: string[] = [];
  const ignoredFlagSet = new Set<string>();
  const fileBodyFlags: string[] = [];
  const fileBodyFlagSet = new Set<string>();
  const basicAuthFlags: string[] = [];
  const basicAuthFlagSet = new Set<string>();
  const cookieFlags: string[] = [];
  const cookieFlagSet = new Set<string>();
  const lossyWarnings: ImporterLossyWarning[] = [];
  const lossyWarningSet = new Set<ImporterLossyWarning>();

  let explicitMethod: string | null = null;
  let url: string | null = null;
  let basicAuth: CurlBasicAuth | null = null;
  let followRedirects = false;
  let userAgent: string | null = null;
  let cookie: string | null = null;
  let isHeadRequest = false;
  let convertBodyToQuery = false;
  let hasDataFlag = false;
  let usedJsonFlag = false;
  let usedNonJsonDataFlag = false;
  let afterDoubleDash = false;

  const recordIgnoredFlag = (flagName: string) => {
    addUnique(ignoredFlags, ignoredFlagSet, flagName);
    warnings.push(`Unknown flag ignored: ${flagName}`);
    const lossy = LOSSY_WARNING_BY_FLAG[flagName] ?? 'curl-other-flag';
    addUnique(lossyWarnings, lossyWarningSet, lossy);
  };

  const recordFileBodyFlag = (flagName: string) => {
    addUnique(fileBodyFlags, fileBodyFlagSet, flagName);
    addUnique(lossyWarnings, lossyWarningSet, 'curl-data-binary-file');
  };

  const addHeader = (raw: string) => {
    const colon = raw.indexOf(':');
    if (colon <= 0) {
      warnings.push(`Header without colon: ${raw}`);
      return;
    }
    const name = raw.slice(0, colon).trim();
    const value = raw.slice(colon + 1).trim();
    if (name.length > 0) {
      headerList.push({ name, value });
      headers[name] = value;
    }
  };

  const addBasicAuth = (flagName: string, raw: string) => {
    addUnique(basicAuthFlags, basicAuthFlagSet, flagName);
    addUnique(lossyWarnings, lossyWarningSet, 'curl-basic-auth');
    const sep = raw.indexOf(':');
    if (sep >= 0) {
      basicAuth = { user: raw.slice(0, sep), password: raw.slice(sep + 1) };
    } else {
      basicAuth = { user: raw, password: '' };
    }
  };

  const setUrl = (candidate: string) => {
    if (candidate.length === 0) return;
    if (url === null) {
      url = candidate;
    } else {
      warnings.push(`Additional URL ignored: ${candidate}`);
    }
  };

  const applySupportedValueFlag = (flag: string, value: string): boolean => {
    if (flag === '-X' || flag === '--request') {
      const normalized = value.trim().toUpperCase();
      if (normalized.length > 0) {
        explicitMethod = normalized;
      }
      return true;
    }
    if (flag === '-H' || flag === '--header') {
      addHeader(value);
      return true;
    }
    if (flag === '-d' || flag === '--data' || flag === '--data-ascii') {
      hasDataFlag = true;
      if (value.startsWith('@')) {
        recordFileBodyFlag(flag);
      } else {
        usedNonJsonDataFlag = true;
        bodyPieces.push({ value, joinWithAmp: true });
      }
      return true;
    }
    if (flag === '--data-raw') {
      hasDataFlag = true;
      usedNonJsonDataFlag = true;
      bodyPieces.push({ value, joinWithAmp: true });
      return true;
    }
    if (flag === '--data-binary') {
      hasDataFlag = true;
      if (value.startsWith('@')) {
        recordFileBodyFlag(flag);
      } else {
        usedNonJsonDataFlag = true;
        bodyPieces.push({ value, joinWithAmp: true });
      }
      return true;
    }
    if (flag === '--data-urlencode') {
      hasDataFlag = true;
      // `@file` and `name@file` read a file; an `@` after `=` is plain data.
      if (/^[^=]*@/.test(value)) {
        recordFileBodyFlag(flag);
      } else {
        usedNonJsonDataFlag = true;
        bodyPieces.push({ value: urlEncodeDataPiece(value), joinWithAmp: true });
      }
      return true;
    }
    if (flag === '--json') {
      hasDataFlag = true;
      usedJsonFlag = true;
      if (value.startsWith('@')) {
        recordFileBodyFlag(flag);
      } else {
        bodyPieces.push({ value, joinWithAmp: false });
      }
      return true;
    }
    if (flag === '-u' || flag === '--user') {
      addBasicAuth(flag, value);
      return true;
    }
    if (flag === '-A' || flag === '--user-agent') {
      userAgent = value;
      return true;
    }
    if (flag === '-b' || flag === '--cookie') {
      addUnique(cookieFlags, cookieFlagSet, flag);
      addUnique(lossyWarnings, lossyWarningSet, 'curl-cookie-jar');
      cookie = value;
      return true;
    }
    if (flag === '--url') {
      setUrl(value);
      return true;
    }
    return false;
  };

  const applyBooleanFlag = (flag: string): void => {
    if (flag === '-L' || flag === '--location') {
      followRedirects = true;
    } else if (flag === '-G' || flag === '--get') {
      convertBodyToQuery = true;
    } else if (flag === '-I' || flag === '--head') {
      isHeadRequest = true;
    } else if (flag === '--basic') {
      addUnique(basicAuthFlags, basicAuthFlagSet, flag);
      addUnique(lossyWarnings, lossyWarningSet, 'curl-basic-auth');
    }
  };

  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i];
    if (token === undefined) continue;

    if (afterDoubleDash) {
      setUrl(token);
      continue;
    }

    if (token === '--') {
      afterDoubleDash = true;
      continue;
    }

    if (token.startsWith('--')) {
      const eq = token.indexOf('=');
      const flagName = eq > 2 ? token.slice(0, eq) : token;
      const inlineValue = eq > 2 ? token.slice(eq + 1) : undefined;

      if (LONG_SUPPORTED_VALUE_FLAGS.has(flagName)) {
        const value = inlineValue !== undefined ? inlineValue : tokens[++i];
        if (value !== undefined) {
          applySupportedValueFlag(flagName, value);
        }
        continue;
      }

      if (LONG_IGNORED_VALUE_FLAGS.has(flagName)) {
        if (inlineValue === undefined && i + 1 < tokens.length) {
          i += 1;
        }
        recordIgnoredFlag(flagName);
        continue;
      }

      if (LONG_BOOLEAN_FLAGS.has(flagName)) {
        applyBooleanFlag(flagName);
        continue;
      }

      // Unknown long flag: record only the flag name (never an inline secret value).
      recordIgnoredFlag(flagName);
      if (inlineValue === undefined) {
        const next = tokens[i + 1];
        if (next !== undefined && !next.startsWith('-') && !looksLikeUrl(next)) {
          i += 1;
        }
      }
      continue;
    }

    if (token.startsWith('-') && token.length >= 2) {
      const cluster = token.slice(1);
      for (let j = 0; j < cluster.length; j += 1) {
        const ch = cluster[j]!;
        const shortFlag = `-${ch}`;

        if (SHORT_BOOLEAN_FLAGS.has(ch)) {
          applyBooleanFlag(shortFlag);
          continue;
        }

        if (SHORT_SUPPORTED_VALUE_FLAGS.has(ch)) {
          const rest = cluster.slice(j + 1);
          const value = rest.length > 0 ? rest : tokens[++i];
          if (value !== undefined) {
            applySupportedValueFlag(shortFlag, value);
          }
          break;
        }

        if (SHORT_IGNORED_VALUE_FLAGS.has(ch)) {
          const rest = cluster.slice(j + 1);
          if (rest.length === 0 && i + 1 < tokens.length) {
            i += 1;
          }
          recordIgnoredFlag(shortFlag);
          break;
        }

        recordIgnoredFlag(shortFlag);
        if (j === cluster.length - 1) {
          const next = tokens[i + 1];
          if (next !== undefined && !next.startsWith('-') && !looksLikeUrl(next)) {
            i += 1;
          }
        }
        break;
      }
      continue;
    }

    setUrl(token);
  }

  const resolvedUrl = url as string | null;
  if (resolvedUrl === null) {
    return {
      ok: false,
      error: 'missingUrl',
      ...(fileBodyFlags.length > 0 ? { fileBodyFlags } : {}),
    };
  }

  if (usedJsonFlag) {
    if (!hasHeader(headerList, 'content-type')) {
      headerList.push({ name: 'Content-Type', value: 'application/json' });
      headers['Content-Type'] = 'application/json';
    }
    if (!hasHeader(headerList, 'accept')) {
      headerList.push({ name: 'Accept', value: 'application/json' });
      headers['Accept'] = 'application/json';
    }
  }

  if (basicAuth !== null && hasHeader(headerList, 'Authorization')) {
    warnings.push(
      'Both -u and an explicit Authorization header were set; basic auth will overwrite the header.'
    );
  }

  let body: string | null = null;
  if (bodyPieces.length > 0) {
    body = bodyPieces[0]!.value;
    for (let idx = 1; idx < bodyPieces.length; idx += 1) {
      const piece = bodyPieces[idx]!;
      body += piece.joinWithAmp ? `&${piece.value}` : piece.value;
    }
  }

  let bodySource: CurlBodySource =
    body === null ? 'none' : usedJsonFlag && !usedNonJsonDataFlag ? 'json' : 'data';

  const impliedMethod = isHeadRequest
    ? 'HEAD'
    : hasDataFlag && !convertBodyToQuery
      ? 'POST'
      : 'GET';
  const method = explicitMethod ?? impliedMethod;

  let effectiveUrl: string = resolvedUrl;
  let effectiveBody = body;
  if (convertBodyToQuery && body !== null) {
    if (body.length > 0) {
      const hashIndex = resolvedUrl.indexOf('#');
      const base = hashIndex >= 0 ? resolvedUrl.slice(0, hashIndex) : resolvedUrl;
      const hash = hashIndex >= 0 ? resolvedUrl.slice(hashIndex) : '';
      const separator =
        base.endsWith('?') || base.endsWith('&') ? '' : base.includes('?') ? '&' : '?';
      effectiveUrl = `${base}${separator}${body}${hash}`;
    }
    effectiveBody = null;
    bodySource = 'none';
  }

  return {
    ok: true,
    command: {
      url: effectiveUrl,
      method,
      impliedMethod,
      headerList: Object.freeze([...headerList]),
      headers: Object.freeze({ ...headers }),
      body: effectiveBody,
      bodySource,
      basicAuth,
      basicAuthFlags: Object.freeze([...basicAuthFlags]),
      followRedirects,
      userAgent,
      cookie,
      cookieFlags: Object.freeze([...cookieFlags]),
      fileBodyFlags: Object.freeze([...fileBodyFlags]),
      ignoredFlags: Object.freeze([...ignoredFlags]),
      lossyWarnings: Object.freeze([...lossyWarnings]),
      warnings: Object.freeze([...warnings]),
    },
  };
}
