const LOCAL_MCP_SESSION_VERSION = 1;

export interface LocalMcpSessionDescriptor {
  readonly version: 1;
  readonly pid: number;
  readonly endpoint: string;
  readonly token: string;
  readonly projectName: string;
  readonly startedAt: string;
  readonly sharesWorkbench: boolean;
}

const MAX_TOKEN_CHARS = 512;
const MIN_TOKEN_CHARS = 16;
const MAX_POSIX_PID = 0x7fffffff;
const VISIBLE_ASCII_TOKEN_RE = /^[\x21-\x7e]+$/u;

function isValidLoopbackMcpEndpoint(value: string): boolean {
  if (typeof value !== 'string' || value.length === 0 || value.length > 512) return false;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  if (url.protocol !== 'http:' || url.hostname !== '127.0.0.1') return false;
  if (url.username !== '' || url.password !== '' || url.search !== '' || url.hash !== '') return false;
  if (url.pathname !== '/mcp') return false;
  const port = Number(url.port);
  return Number.isInteger(port) && port >= 1 && port <= 65535;
}

export function parseLocalMcpSessionDescriptor(raw: unknown): LocalMcpSessionDescriptor | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const record = raw as Record<string, unknown>;
  if (record.version !== LOCAL_MCP_SESSION_VERSION) return null;
  if (
    typeof record.pid !== 'number' ||
    !Number.isInteger(record.pid) ||
    record.pid <= 0 ||
    record.pid > MAX_POSIX_PID
  ) {
    return null;
  }
  if (typeof record.endpoint !== 'string' || !isValidLoopbackMcpEndpoint(record.endpoint)) return null;
  if (
    typeof record.token !== 'string' ||
    record.token.length < MIN_TOKEN_CHARS ||
    record.token.length > MAX_TOKEN_CHARS ||
    !VISIBLE_ASCII_TOKEN_RE.test(record.token)
  ) {
    return null;
  }
  if (typeof record.projectName !== 'string' || record.projectName.length === 0 || record.projectName.length > 260) {
    return null;
  }
  if (typeof record.startedAt !== 'string' || record.startedAt.length === 0 || record.startedAt.length > 64) {
    return null;
  }
  if (typeof record.sharesWorkbench !== 'boolean') return null;

  return {
    version: LOCAL_MCP_SESSION_VERSION,
    pid: record.pid,
    endpoint: record.endpoint,
    token: record.token,
    projectName: record.projectName,
    startedAt: record.startedAt,
    sharesWorkbench: record.sharesWorkbench,
  };
}
