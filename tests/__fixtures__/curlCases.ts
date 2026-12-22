/**
 * Shared tabular cURL fixtures executed across all three parser entry points:
 * HTTP Workspace / Import Preview (`curlImporter`), cURL-to-Code (`curlToCode`),
 * and Smart Paste (`applyPasteIntent`).
 */

export interface SharedCurlParityCase {
  readonly label: string;
  readonly input: string;
  readonly expectedUrl: string;
  readonly expectedMethod: string;
  readonly expectedBody: string | null;
  readonly expectedHttpContentType?: string;
  readonly expectedUserAgent?: string;
  readonly expectedDroppedFlags?: readonly string[];
  readonly expectedFollowRedirects?: boolean;
}

export const SHARED_CURL_PARITY_CASES: readonly SharedCurlParityCase[] = [
  {
    label: 'multiple -d flags joined with & and default form-urlencoded Content-Type',
    input:
      'curl -d grant_type=cc -d client_id=abc -d client_secret=zzz https://auth.example.com/token',
    expectedUrl: 'https://auth.example.com/token',
    expectedMethod: 'POST',
    expectedBody: 'grant_type=cc&client_id=abc&client_secret=zzz',
    expectedHttpContentType: 'application/x-www-form-urlencoded',
  },
  {
    label: '--data-raw inline payload gets form-urlencoded default Content-Type',
    input: "curl --data-raw 'a=1' https://api.example.com/form",
    expectedUrl: 'https://api.example.com/form',
    expectedMethod: 'POST',
    expectedBody: 'a=1',
    expectedHttpContentType: 'application/x-www-form-urlencoded',
  },
  {
    label: '--data-binary inline payload gets form-urlencoded default Content-Type',
    input: "curl --data-binary 'a=1' https://api.example.com/bin",
    expectedUrl: 'https://api.example.com/bin',
    expectedMethod: 'POST',
    expectedBody: 'a=1',
    expectedHttpContentType: 'application/x-www-form-urlencoded',
  },
  {
    label: '-A sets User-Agent without polluting the URL',
    input: 'curl -A "Mozilla/5.0" https://a.b',
    expectedUrl: 'https://a.b',
    expectedMethod: 'GET',
    expectedBody: null,
    expectedUserAgent: 'Mozilla/5.0',
  },
  {
    label: '--max-time with separate arg preserves URL and reports dropped flag',
    input: 'curl --max-time 10 https://a.b',
    expectedUrl: 'https://a.b',
    expectedMethod: 'GET',
    expectedBody: null,
    expectedDroppedFlags: ['--max-time'],
  },
  {
    label: '--max-time=10 preserves URL and reports normalized flag name only',
    input: 'curl --max-time=10 https://a.b',
    expectedUrl: 'https://a.b',
    expectedMethod: 'GET',
    expectedBody: null,
    expectedDroppedFlags: ['--max-time'],
  },
  {
    label: '-m with separate arg preserves URL and reports dropped flag',
    input: 'curl -m 10 https://a.b',
    expectedUrl: 'https://a.b',
    expectedMethod: 'GET',
    expectedBody: null,
    expectedDroppedFlags: ['-m'],
  },
  {
    label: '-m10 attached short flag preserves URL and reports normalized -m',
    input: 'curl -m10 https://a.b',
    expectedUrl: 'https://a.b',
    expectedMethod: 'GET',
    expectedBody: null,
    expectedDroppedFlags: ['-m'],
  },
  {
    label: '-G moves -d data to query string and forces GET with no body',
    input: 'curl -G https://a.b -d q=hola',
    expectedUrl: 'https://a.b?q=hola',
    expectedMethod: 'GET',
    expectedBody: null,
  },
  {
    label: '-x proxy with separate arg preserves URL and reports dropped flag',
    input: 'curl -x http://proxy:8080 https://a.b',
    expectedUrl: 'https://a.b',
    expectedMethod: 'GET',
    expectedBody: null,
    expectedDroppedFlags: ['-x'],
  },
  {
    label: '-xhttp://proxy:8080 attached short flag preserves URL and reports -x',
    input: 'curl -xhttp://proxy:8080 https://a.b',
    expectedUrl: 'https://a.b',
    expectedMethod: 'GET',
    expectedBody: null,
    expectedDroppedFlags: ['-x'],
  },
  {
    label: '-e referer preserves URL and reports dropped flag',
    input: 'curl -e https://ref.example https://a.b',
    expectedUrl: 'https://a.b',
    expectedMethod: 'GET',
    expectedBody: null,
    expectedDroppedFlags: ['-e'],
  },
  {
    label: 'boolean -i never swallows following localhost URL',
    input: 'curl -i localhost:3000/x',
    expectedUrl: 'localhost:3000/x',
    expectedMethod: 'GET',
    expectedBody: null,
  },
  {
    label: 'short cluster -sSLo out.json parses letter-by-letter and consumes output path',
    input: 'curl -sSLo out.json https://a.b',
    expectedUrl: 'https://a.b',
    expectedMethod: 'GET',
    expectedBody: null,
    expectedDroppedFlags: ['-o'],
    expectedFollowRedirects: true,
  },
  {
    label: 'short cluster -sXPOST sets method POST without consuming URL',
    input: 'curl -sXPOST https://a.b',
    expectedUrl: 'https://a.b',
    expectedMethod: 'POST',
    expectedBody: null,
  },
  {
    label: 'short cluster -sd a=1 consumes data value and preserves URL',
    input: 'curl -sd a=1 https://a.b',
    expectedUrl: 'https://a.b',
    expectedMethod: 'POST',
    expectedBody: 'a=1',
    expectedHttpContentType: 'application/x-www-form-urlencoded',
  },
  {
    label: "ANSI-C $'...' quoting decodes escapes",
    input: "curl -d $'it\\'s\\nok' https://a.b",
    expectedUrl: 'https://a.b',
    expectedMethod: 'POST',
    expectedBody: "it's\nok",
    expectedHttpContentType: 'application/x-www-form-urlencoded',
  },
  {
    label: "adjacent single-quote concatenation 'it'\\''s' decodes apostrophe",
    input: "curl -d 'it'\\''s' https://a.b",
    expectedUrl: 'https://a.b',
    expectedMethod: 'POST',
    expectedBody: "it's",
    expectedHttpContentType: 'application/x-www-form-urlencoded',
  },
  {
    label: 'uppercase CURL command is accepted',
    input: 'CURL https://a.b',
    expectedUrl: 'https://a.b',
    expectedMethod: 'GET',
    expectedBody: null,
  },
  {
    label: 'repeated --json concatenates without & and sets application/json',
    input: `curl --json '{"a":' --json '1}' https://a.b`,
    expectedUrl: 'https://a.b',
    expectedMethod: 'POST',
    expectedBody: '{"a":1}',
    expectedHttpContentType: 'application/json',
  },
  {
    label: 'end-of-options -- treats subsequent tokens as URL',
    input: 'curl -s -- https://a.b/after',
    expectedUrl: 'https://a.b/after',
    expectedMethod: 'GET',
    expectedBody: null,
  },
];
