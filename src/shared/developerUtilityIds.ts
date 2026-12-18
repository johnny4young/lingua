export const DEVELOPER_UTILITY_IDS = [
  'json',
  'base64',
  'url',
  'url-parser',
  'uuid',
  'hash',
  'timestamp',
  'jwt',
  'regex',
  'color',
  'diff',
  'number-base',
  'beautify-minify',
  'string-case',
  'html-entity',
  'string-inspector',
  'qr-code',
  'backslash-escape',
  'random-string',
  'mock-data',
  'base64-image',
  'lorem-ipsum',
  'svg-to-css',
  'cron-parser',
  'html-to-jsx',
  'curl-to-code',
  'yaml-json',
  'json-csv',
  'markdown-preview',
  'sql-formatter',
  'utility-pipelines',
] as const;

export type DeveloperUtilityId = (typeof DEVELOPER_UTILITY_IDS)[number];

export const DEFAULT_DEVELOPER_UTILITY_ID: DeveloperUtilityId = 'json';

const DEVELOPER_UTILITY_ID_SET: ReadonlySet<string> = new Set(DEVELOPER_UTILITY_IDS);

export function isDeveloperUtilityId(value: unknown): value is DeveloperUtilityId {
  return typeof value === 'string' && DEVELOPER_UTILITY_ID_SET.has(value);
}
