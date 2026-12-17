import type { RootId } from './fs/brandedIds';

export const LOCAL_MCP_TOOL_NAMES = [
  'lingua_project_info',
  'lingua_list_files',
  'lingua_read_file',
  'lingua_search_project',
] as const;

/** Tools that read the owner window's tabs and run output; registered only with the workbench acknowledgement. */
export const LOCAL_MCP_WORKBENCH_TOOL_NAMES = ['lingua_workbench', 'lingua_read_tab'] as const;

export type LocalMcpToolName =
  | (typeof LOCAL_MCP_TOOL_NAMES)[number]
  | (typeof LOCAL_MCP_WORKBENCH_TOOL_NAMES)[number];

export interface LocalMcpAcknowledgement {
  readonly readOnlySourceAccess: true;
  /** Also share open tabs, unsaved buffers and their latest run output. */
  readonly shareWorkbench?: boolean;
}

export type LocalMcpWorkbenchRequest =
  | { readonly kind: 'tabs' }
  | { readonly kind: 'tab'; readonly tabId?: string };

/** Main -> renderer: answer with `local-mcp:workbench-response` and the same id. */
export interface LocalMcpWorkbenchQuery {
  readonly requestId: string;
  readonly request: LocalMcpWorkbenchRequest;
}

export type LocalMcpTabKind = 'code' | 'notebook' | 'sql' | 'http' | 'utilities';
export type LocalMcpRunStatus = 'running' | 'success' | 'error' | 'timeout' | 'stopped';
export type LocalMcpReadTabSection = 'run' | 'input' | 'content' | 'notebookCells' | 'debug';

export interface LocalMcpDiagnostic {
  readonly line: number;
  readonly column?: number;
  readonly severity: 'error' | 'warning' | 'info';
  readonly message: string;
}

export interface LocalMcpPausedDebugFrame {
  readonly line: number;
  readonly reason: 'user-breakpoint' | 'step' | 'exception';
  readonly runtime?: 'js' | 'python' | 'go' | 'rust';
  readonly locals: Readonly<Record<string, string>>;
  readonly callStack: readonly {
    readonly functionName: string;
    readonly line: number;
    readonly declarationLine?: number;
  }[];
  readonly watches?: readonly {
    readonly expression: string;
    readonly value?: string;
    readonly error?: string;
    readonly pending?: true;
  }[];
}

export interface LocalMcpTabSummary {
  readonly id: string;
  readonly title: string;
  readonly kind: LocalMcpTabKind;
  readonly language: string;
  /** Project-relative path when the tab is a file of the approved project. */
  readonly file?: string;
  /** Sent by the renderer so main can tell project files from others; never returned to clients. */
  readonly rootId?: string;
  /** Sent by the renderer when a tab carries an external disk path without an approved rootId; never returned to clients. */
  readonly outsideProject?: boolean;
  readonly unsaved: boolean;
  readonly active: boolean;
  readonly lastRun?: { readonly status: LocalMcpRunStatus; readonly durationMs?: number; readonly line?: number };
  readonly pausedAtLine?: number;
  /** Set by main when the tab's text and run are not shared. */
  readonly withheld?: 'sensitive-path' | 'outside-project';
}

/** Anonymous stub returned for an active tab outside the approved project (no title, path, or run). */
interface LocalMcpOutsideProjectTab {
  readonly active: boolean;
  readonly withheld: 'outside-project';
}

export type LocalMcpWorkbenchListedTab = LocalMcpTabSummary | LocalMcpOutsideProjectTab;

export interface LocalMcpConsoleLine {
  readonly type: 'log' | 'warn' | 'error' | 'info' | 'result';
  readonly text: string;
  readonly line?: number;
}

export interface LocalMcpNotebookCell {
  readonly id: string;
  readonly kind: 'code' | 'markdown';
  readonly language?: string;
  readonly source: string;
  readonly status?: string;
  readonly output?: string;
}

export interface LocalMcpTabDetail extends LocalMcpTabSummary {
  readonly debug?: LocalMcpPausedDebugFrame;
  readonly contentRange?: { readonly startLine: number; readonly endLine: number; readonly totalLines: number };
  /** Current buffer text, including unsaved edits. */
  readonly content?: string;
  readonly notebookCells?: readonly LocalMcpNotebookCell[];
  readonly input?: { readonly stdin?: string; readonly args?: readonly string[]; readonly inputSet?: string };
  readonly run?: {
    readonly status: LocalMcpRunStatus;
    readonly stale?: true;
    readonly number?: number;
    readonly durationMs?: number;
    readonly error?: { readonly message: string; readonly line?: number; readonly column?: number; readonly stack?: string };
    readonly diagnostics?: readonly LocalMcpDiagnostic[];
    readonly console?: readonly LocalMcpConsoleLine[];
    /** Inline values Lingua shows next to each line, from the latest run. */
    readonly lineValues?: readonly { readonly line: number; readonly value: string }[];
    readonly output?: string;
    /** True when the tab is inactive so its error, full output, or console are omitted. */
    readonly detailsLimitedToActiveTab?: true;
  };
}

export type LocalMcpTabDetailResult = LocalMcpTabDetail | LocalMcpOutsideProjectTab;

export type LocalMcpWorkbenchAnswer =
  | { readonly ok: true; readonly tabs: readonly LocalMcpTabSummary[] }
  | { readonly ok: true; readonly tab: LocalMcpTabDetail }
  | { readonly ok: false; readonly reason: 'no-tab' | 'unavailable' };


export type LocalMcpStopReason =
  | 'app-quit'
  | 'owner-destroyed'
  | 'project-revoked'
  | 'replaced'
  | 'user';

export type LocalMcpStartFailureReason =
  | 'invalid-acknowledgement'
  | 'invalid-project'
  | 'listen-failed'
  | 'owner-destroyed';

interface LocalMcpStoppedState {
  readonly status: 'stopped';
  readonly reason?: LocalMcpStopReason;
}

export interface LocalMcpRunningState {
  readonly status: 'running';
  readonly endpoint: string;
  /** Session-only bearer token. Never persisted or logged. */
  readonly accessToken: string;
  readonly projectName: string;
  readonly startedAt: string;
  readonly requestCount: number;
  readonly toolCallCount: number;
  readonly tools: readonly LocalMcpToolName[];
}

export type LocalMcpState = LocalMcpStoppedState | LocalMcpRunningState;

export type LocalMcpStartResult =
  | { readonly ok: true; readonly state: LocalMcpRunningState }
  | { readonly ok: false; readonly reason: LocalMcpStartFailureReason };

export interface LocalMcpBridge {
  getState: () => Promise<LocalMcpState>;
  start: (rootId: RootId, acknowledgement: LocalMcpAcknowledgement) => Promise<LocalMcpStartResult>;
  stop: () => Promise<LocalMcpState>;
  onStateChanged: (handler: (state: LocalMcpState) => void) => () => void;
  /** Main asks the owner window for workbench context while the server runs with sharing on. */
  onWorkbenchQuery?: (handler: (query: LocalMcpWorkbenchQuery) => void) => () => void;
  answerWorkbenchQuery?: (requestId: string, answer: LocalMcpWorkbenchAnswer) => Promise<void>;
}
