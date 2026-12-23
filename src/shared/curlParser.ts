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

const flagSet = (names: string): ReadonlySet<string> => new Set(names.trim().split(/\s+/));

// The four tables cover every option of curl 8.7.1 `--help all`, plus later additions.

const SUPPORTED_VALUE_FLAGS = flagSet(`
  -X --request -H --header -d --data --data-ascii --data-raw --data-binary --data-urlencode --json
  -u --user -A --user-agent -b --cookie --url
`);

/** Honored, or without effect on the request Lingua builds, so not reported. */
const QUIET_BOOLEAN_FLAGS = flagSet(`
  -# --progress-bar --no-progress-meter -s --silent -S --show-error -v --verbose --styled-output
  -i --include --show-headers -N --no-buffer -f --fail --fail-with-body --fail-early -g --globoff
  -q --disable --compressed --trace-ids --trace-time
  -L --location --follow -I --head -G --get --basic
`);

const IGNORED_BOOLEAN_FLAGS = flagSet(`
  -0 --http1.0 -1 --tlsv1 -2 --sslv2 -3 --sslv3 -4 --ipv4 -6 --ipv6 -a --append -B --use-ascii
  -j --junk-session-cookies -J --remote-header-name -k --insecure -l --list-only -M --manual
  -n --netrc -O --remote-name -p --proxytunnel -R --remote-time -V --version -Z --parallel
  --anyauth --ca-native --cert-status --compressed-ssh --create-dirs --crlf --digest --disable-eprt
  --disable-epsv --disallow-username-in-url --doh-cert-status --doh-insecure --false-start
  --form-escape --ftp-create-dirs --ftp-pasv --ftp-pret --ftp-skip-pasv-ip --ftp-ssl
  --ftp-ssl-ccc --ftp-ssl-control --ftp-ssl-reqd --haproxy-protocol --http0.9 --http1.1 --http2
  --http2-prior-knowledge --http3 --http3-only --ignore-content-length --location-trusted
  --mail-rcpt-allowfails --metalink --mptcp --negotiate --netrc-optional --ntlm --ntlm-wb --out-null
  --parallel-immediate --path-as-is --post301 --post302 --post303 --proxy-anyauth --proxy-basic
  --proxy-ca-native --proxy-digest --proxy-http2 --proxy-insecure --proxy-negotiate --proxy-ntlm
  --proxy-ssl-allow-beast --proxy-ssl-auto-client-cert --proxy-tlsv1 --raw --remote-name-all
  --remove-on-error --retry-all-errors --retry-connrefused --sasl-ir --skip-existing
  --socks5-basic --socks5-gssapi --socks5-gssapi-nec --ssl --ssl-allow-beast --ssl-auto-client-cert
  --ssl-no-revoke --ssl-reqd --ssl-revoke-best-effort --suppress-connect-headers --tcp-fastopen
  --tcp-nodelay --tftp-no-options --tls-earlydata --tlsv1.0 --tlsv1.1 --tlsv1.2 --tlsv1.3
  --tr-encoding --xattr
`);

const IGNORED_VALUE_FLAGS = flagSet(`
  -c --cookie-jar -C --continue-at -D --dump-header -e --referer -E --cert -F --form --form-string
  -h --help -K --config -m --max-time -o --output -P --ftp-port -Q --quote -r --range
  -t --telnet-option -T --upload-file -U --proxy-user -w --write-out -x --proxy -y --speed-time
  -Y --speed-limit -z --time-cond
  --abstract-unix-socket --alt-svc --aws-sigv4 --cacert --capath --cert-type --ciphers
  --connect-timeout --connect-to --create-file-mode --crlfile --curves --delegation --dns-interface
  --dns-ipv4-addr --dns-ipv6-addr --dns-servers --doh-url --ech --egd-file --engine --etag-compare
  --etag-save --expect100-timeout --ftp-account --ftp-alternative-to-user --ftp-method
  --ftp-ssl-ccc-mode --happy-eyeballs-timeout-ms --haproxy-clientip --hostpubmd5 --hostpubsha256
  --hsts --interface --ip-tos --ipfs-gateway --keepalive-cnt --keepalive-time --key --key-type
  --knownhosts --krb --libcurl --limit-rate --local-port --login-options --mail-auth --mail-from
  --mail-rcpt --max-filesize --max-redirs --netrc-file --noproxy --oauth2-bearer --output-dir
  --parallel-max --parallel-max-host --pass --pinnedpubkey --preproxy --proto --proto-default
  --proto-redir --proxy-cacert --proxy-capath --proxy-cert --proxy-cert-type --proxy-ciphers
  --proxy-crlfile --proxy-header --proxy-key --proxy-key-type --proxy-pass --proxy-pinnedpubkey
  --proxy-service-name --proxy-tls13-ciphers --proxy-tlsauthtype --proxy-tlspassword
  --proxy-tlsuser --proxy1.0 --pubkey --random-file --rate --request-target --resolve --retry
  --retry-delay --retry-max-time --sasl-authzid --service-name --sigalgs --socks4 --socks4a
  --socks5 --socks5-gssapi-service --socks5-hostname --ssl-sessions --stderr --tftp-blksize
  --tls-max --tls13-ciphers --tlsauthtype --tlspassword --tlsuser --trace --trace-ascii
  --trace-config --unix-socket --upload-flags --url-query --variable --vlan-priority
`);

const LOSSY_WARNING_BY_FLAG: Readonly<Record<string, ImporterLossyWarning>> = {
  '-F': 'curl-multipart-form',
  '--form': 'curl-multipart-form',
  '--form-string': 'curl-multipart-form',
  '-c': 'curl-cookie-write',
  '--cookie-jar': 'curl-cookie-write',
  '-o': 'curl-output-file',
  '--output': 'curl-output-file',
  '-O': 'curl-output-file',
  '--remote-name': 'curl-output-file',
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

const SURE_URL = /^(?:https?:\/\/|\{\{|\$)/i;

/** Scheme, `{{variable}}`, `$VAR`, localhost, dotted host, host:port or host/path. */
function looksLikeUrl(token: string): boolean {
  return (
    !/\s/.test(token) &&
    /^(?:[a-z][a-z0-9+.-]*:\/\/|\{\{|\$|localhost$|[\w-]+(?:\.[\w-]+)+(?:[:/?#]|$)|[\w.-]+(?::\d+(?:[/?#]|$)|\/))/i.test(
      token
    )
  );
}

/**
 * Percent-encode a `--data-urlencode` argument per cURL's rules:
 * `name=value` encodes only value; `=value` drops the `=`; bare encodes all.
 */
function urlEncodeDataPiece(piece: string): string {
  // `encodeURIComponent` throws on lone surrogates.
  const wellFormed = piece.replace(/\p{Surrogate}/gu, '\uFFFD');
  const eq = wellFormed.indexOf('=');
  const name = eq > 0 ? wellFormed.slice(0, eq + 1) : '';
  return name + encodeURIComponent(wellFormed.slice(eq + 1));
}

function skipLineContinuation(input: string, index: number): number {
  const next = input[index + 1];
  const after = input[index + 2];
  if ((next === '\r' && after === '\n') || (next === '\n' && after === '\r')) {
    return index + 3;
  }
  return index + 2;
}

const BYTE_ESCAPE = /\\(?:x([0-9a-fA-F]{1,2})|([0-7]{1,3}))/y;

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
    case 'x':
    case '0':
    case '1':
    case '2':
    case '3':
    case '4':
    case '5':
    case '6':
    case '7': {
      // Consecutive byte escapes form one UTF-8 sequence.
      const bytes: number[] = [];
      BYTE_ESCAPE.lastIndex = backslashIndex;
      let nextIndex = backslashIndex;
      for (let match = BYTE_ESCAPE.exec(input); match; match = BYTE_ESCAPE.exec(input)) {
        bytes.push(
          match[1] !== undefined
            ? Number.parseInt(match[1], 16)
            : Number.parseInt(match[2] ?? '0', 8) & 0xff
        );
        nextIndex = BYTE_ESCAPE.lastIndex;
      }
      if (bytes.length === 0) return { text: '\\x', nextIndex: backslashIndex + 2 };
      return { text: new TextDecoder().decode(new Uint8Array(bytes)), nextIndex };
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

/** `>out`, `2>&1`, `< in`: the operator and the word after it belong to the shell. */
const SHELL_REDIRECT = /(?:&|\d)?>>?[&|]?|<<<|<(?=\s)/y;
/** Ends the command at the start of a word: pipe, list, background or heredoc. */
const SHELL_END_AT_WORD = /[|;&]|<<-?\s*(['"]?)\w+\1[ \t]*(?:[\r\n]|$)/y;
/** The same glued to the previous word, only before a space so URLs keep `;` and `&`. */
const SHELL_END_AFTER_WORD = /(?:;|\|\|?|&&)(?=\s|$)/y;

function matchAt(pattern: RegExp, input: string, index: number): number {
  pattern.lastIndex = index;
  return pattern.exec(input)?.[0].length ?? 0;
}

/** Split the first command of `input` into words, leaving out what only the shell reads. */
function tokenizeCurl(input: string): string[] {
  const tokens: string[] = [];
  let current = '';
  let currentHasToken = false;
  let skipWord = false;
  let quote: '"' | "'" | "$'" | null = null;
  let i = 0;
  const len = input.length;

  const flush = () => {
    if (currentHasToken) {
      if (!skipWord) tokens.push(current);
      skipWord = false;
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
      if (!currentHasToken) {
        if (char === '#') {
          while (i < len && input[i] !== '\n') i += 1;
          continue;
        }
        const redirect = matchAt(SHELL_REDIRECT, input, i);
        if (redirect > 0) {
          skipWord = true;
          i += redirect;
          continue;
        }
      }
      if (matchAt(currentHasToken ? SHELL_END_AFTER_WORD : SHELL_END_AT_WORD, input, i) > 0) break;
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
  /** Word after an unknown flag: its value, or the URL when nothing else is. */
  let uncertainUrl: string | null = null;
  let basicAuth: CurlBasicAuth | null = null;
  let followRedirects = false;
  let userAgent: string | null = null;
  let cookie: string | null = null;
  let isHeadRequest = false;
  let convertBodyToQuery = false;
  let hasDataFlag = false;
  let hasFormFlag = false;
  let hasUploadFlag = false;
  let usedJsonFlag = false;
  let usedNonJsonDataFlag = false;
  let afterDoubleDash = false;

  const recordIgnoredFlag = (flagName: string) => {
    if (flagName === '-T' || flagName === '--upload-file') {
      hasUploadFlag = true;
      recordFileBodyFlag(flagName);
      return;
    }
    if (LOSSY_WARNING_BY_FLAG[flagName] === 'curl-multipart-form') {
      hasFormFlag = true;
      recordFileBodyFlag(flagName, 'curl-multipart-form');
      return;
    }
    addUnique(ignoredFlags, ignoredFlagSet, flagName);
    warnings.push(`Unknown flag ignored: ${flagName}`);
    const lossy = LOSSY_WARNING_BY_FLAG[flagName] ?? 'curl-other-flag';
    addUnique(lossyWarnings, lossyWarningSet, lossy);
  };

  /** The body cannot be carried over, so sending the request would send nothing. */
  const recordFileBodyFlag = (
    flagName: string,
    lossy: ImporterLossyWarning = 'curl-data-binary-file'
  ) => {
    addUnique(fileBodyFlags, fileBodyFlagSet, flagName);
    addUnique(lossyWarnings, lossyWarningSet, lossy);
  };

  const addHeader = (flagName: string, raw: string) => {
    const colon = raw.indexOf(':');
    if (colon <= 0) {
      addUnique(ignoredFlags, ignoredFlagSet, flagName);
      addUnique(lossyWarnings, lossyWarningSet, 'curl-other-flag');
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
      addUnique(ignoredFlags, ignoredFlagSet, '--url');
      addUnique(lossyWarnings, lossyWarningSet, 'curl-other-flag');
      warnings.push('Additional URL ignored');
      // Typographic quotes and `$(...)` leave stray words, maybe secrets, before the URL.
      const stray = !looksLikeUrl(url) && !/^[a-z][a-z0-9+.-]*:\/\//i.test(url);
      if (stray && SURE_URL.test(candidate) && !candidate.startsWith('$')) url = candidate;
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
      addHeader(flag, value);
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
      // `@file` and `name@file` read a file, but any `=` makes it plain data.
      if (value.includes('@') && !value.includes('=')) {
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
    if (IGNORED_BOOLEAN_FLAGS.has(flag)) recordIgnoredFlag(flag);
    if (
      flag === '-L' ||
      flag === '--location' ||
      flag === '--location-trusted' ||
      flag === '--follow'
    ) {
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

    if (token === '-') continue;

    if (!token.startsWith('-')) {
      setUrl(token);
      continue;
    }

    const isLong = token.startsWith('--');
    const eq = isLong ? token.indexOf('=') : -1;
    const longName = eq > 2 ? token.slice(0, eq) : token;

    // `--next` starts a second request.
    if (longName === '--next') {
      recordIgnoredFlag(longName);
      break;
    }

    const names = isLong ? [longName] : Array.from(token.slice(1), (letter) => `-${letter}`);
    let consumed = 1;
    for (const flag of names) {
      consumed += isLong ? 0 : flag.length - 1;
      if (flag === '-:') {
        recordIgnoredFlag(flag);
        i = tokens.length;
        break;
      }
      if (QUIET_BOOLEAN_FLAGS.has(flag) || IGNORED_BOOLEAN_FLAGS.has(flag)) {
        applyBooleanFlag(flag);
        continue;
      }
      const attached = isLong
        ? eq > 2
          ? token.slice(eq + 1)
          : undefined
        : token.slice(consumed) || undefined;

      if (SUPPORTED_VALUE_FLAGS.has(flag) || IGNORED_VALUE_FLAGS.has(flag)) {
        const value = attached ?? tokens[++i];
        if (IGNORED_VALUE_FLAGS.has(flag)) recordIgnoredFlag(flag);
        else if (value !== undefined) applySupportedValueFlag(flag, value);
        break;
      }

      // Anything not shaped like an option may be a secret, so it is not named.
      if (/^--?[a-z0-9][a-z0-9.-]*$/i.test(flag)) recordIgnoredFlag(flag);
      const next = tokens[i + 1];
      const takesNoValue = eq > 2 || flag.startsWith('--no-');
      if (!takesNoValue && next !== undefined && !next.startsWith('-')) {
        const better =
          uncertainUrl === null || (SURE_URL.test(next) && !SURE_URL.test(uncertainUrl));
        if (better && looksLikeUrl(next)) uncertainUrl = next;
        i += 1;
      }
      break;
    }
  }

  const resolvedUrl = (url ?? uncertainUrl) as string | null;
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
  // Inline pieces next to a file body would be an incomplete payload.
  if (bodyPieces.length > 0 && fileBodyFlags.length === 0) {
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
    : convertBodyToQuery
      ? 'GET'
      : hasUploadFlag
        ? 'PUT'
        : hasDataFlag || hasFormFlag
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
