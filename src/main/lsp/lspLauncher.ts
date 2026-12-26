import { readLspNavigationCapabilities } from '../../shared/lspNavigation';
import type { LspNavigationCapabilities } from '../../shared/lspNavigation';
import { LspProcess } from './lspProcess';
import type { JsonRpcNotification } from './lspProcess';

export type LspServerStatus =
  | { kind: 'starting' }
  | { kind: 'running'; version: string; navigation: LspNavigationCapabilities }
  | { kind: 'missing'; reason: string }
  | { kind: 'startup-failed'; error: string }
  | { kind: 'degraded'; error: string };

export interface LspServerLauncherOptions {
  workspaceRoot?: string;
  onNotification?: (notification: JsonRpcNotification) => void;
  onStatus?: (status: LspServerStatus) => void;
}

export interface ResolvedLspBinary {
  command: string;
  prefetchedVersion: string | null;
}

export interface LspServerConfig {
  readonly name: string;
  readonly missingReason: string;
  readonly versionEmptyError: string;
  readonly args?: readonly string[];
  readonly buildEnv: () => NodeJS.ProcessEnv;
  readonly resolveBinary: () => Promise<ResolvedLspBinary | null>;
  readonly detectVersion: (command: string) => Promise<string | null>;
}

const RESTART_BACKOFF_MS = 500;
const DISPOSED_STATUS: LspServerStatus = { kind: 'startup-failed', error: 'Launcher disposed' };

/**
 * Encode an absolute path as a `file://` URI without importing `node:url` at
 * module top-level (keeps spawn-mocked unit tests lazy).
 */
export function pathToFileUri(absolutePath: string): string {
  const normalized = absolutePath.replace(/\\/g, '/');
  const prefix = normalized.startsWith('/') ? 'file://' : 'file:///';
  return prefix + encodeURI(normalized).replace(/#/g, '%23').replace(/\?/g, '%3F');
}

export class LspServerLauncher {
  private process: LspProcess | null = null;
  private currentStatus: LspServerStatus = { kind: 'starting' };
  private restartAttempted = false;
  private disposed = false;
  private generation = 0;
  private startPromise: Promise<LspServerStatus> | null = null;
  private restartTimer: ReturnType<typeof setTimeout> | null = null;
  private readonly config: LspServerConfig;
  private readonly options: LspServerLauncherOptions;

  constructor(config: LspServerConfig, options: LspServerLauncherOptions = {}) {
    this.config = config;
    this.options = options;
  }

  status(): LspServerStatus {
    return this.currentStatus;
  }

  start(): Promise<LspServerStatus> {
    if (this.disposed) return Promise.resolve(DISPOSED_STATUS);
    if (this.startPromise) return this.startPromise;
    if (this.process?.isAlive() && this.currentStatus.kind === 'running') {
      return Promise.resolve(this.currentStatus);
    }
    const gen = this.generation;
    const pending = this.runStart(gen);
    const wrapped = pending.finally(() => {
      if (this.startPromise === wrapped) this.startPromise = null;
    });
    this.startPromise = wrapped;
    return wrapped;
  }

  private async runStart(gen: number): Promise<LspServerStatus> {
    this.setStatus({ kind: 'starting' });

    const binary = await this.config.resolveBinary();
    if (this.disposed || this.generation !== gen) return DISPOSED_STATUS;
    if (!binary) {
      const status: LspServerStatus = { kind: 'missing', reason: this.config.missingReason };
      this.setStatus(status);
      return status;
    }

    const version = binary.prefetchedVersion ?? (await this.config.detectVersion(binary.command));
    if (this.disposed || this.generation !== gen) return DISPOSED_STATUS;
    if (!version) {
      const status: LspServerStatus = { kind: 'startup-failed', error: this.config.versionEmptyError };
      this.setStatus(status);
      return status;
    }

    return this.spawnAndInitialize(binary.command, version, gen);
  }

  async restart(): Promise<LspServerStatus> {
    if (this.disposed) return DISPOSED_STATUS;
    this.restartAttempted = false;
    this.generation += 1;
    this.clearRestartTimer();
    this.startPromise = null;
    this.disposeProcess();
    return this.start();
  }

  sendRequest<T = unknown>(method: string, params?: unknown): Promise<T> {
    if (!this.process || !this.process.isAlive()) {
      return Promise.reject(new Error(`${this.config.name} is not running`));
    }
    return this.process.sendRequest<T>(method, params);
  }

  sendNotification(method: string, params?: unknown): void {
    if (!this.process || !this.process.isAlive()) return;
    this.process.sendNotification(method, params);
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.generation += 1;
    this.clearRestartTimer();
    this.startPromise = null;
    this.disposeProcess();
  }

  private clearRestartTimer(): void {
    if (this.restartTimer !== null) {
      clearTimeout(this.restartTimer);
      this.restartTimer = null;
    }
  }

  private shutdownLsp(lsp: LspProcess): void {
    try {
      lsp.sendRequest('shutdown').catch(() => {});
      lsp.sendNotification('exit');
    } catch {
      // Best-effort; process may already be gone.
    }
    lsp.dispose();
  }

  private disposeProcess(): void {
    if (this.process) {
      const target = this.process;
      this.process = null;
      this.shutdownLsp(target);
    }
  }

  private async spawnAndInitialize(
    command: string,
    version: string,
    gen: number
  ): Promise<LspServerStatus> {
    if (this.disposed || this.generation !== gen) return DISPOSED_STATUS;
    const lsp = new LspProcess({
      command,
      ...(this.config.args ? { args: [...this.config.args] } : {}),
      env: this.config.buildEnv(),
      onNotification: notification => {
        if (this.process !== lsp) return;
        this.options.onNotification?.(notification);
      },
      onExit: (code, signal) => {
        if (this.process !== lsp) return;
        this.handleExit(code, signal, gen);
      },
    });
    this.process = lsp;
    lsp.start();

    try {
      const initialization = await lsp.sendRequest('initialize', this.buildInitializeParams());
      if (this.disposed || this.generation !== gen || this.process !== lsp) {
        this.shutdownLsp(lsp);
        return DISPOSED_STATUS;
      }
      lsp.sendNotification('initialized', {});
      const status: LspServerStatus = {
        kind: 'running',
        version,
        navigation: readLspNavigationCapabilities(initialization),
      };
      this.setStatus(status);
      return status;
    } catch (error) {
      if (this.disposed || this.generation !== gen || this.process !== lsp) {
        this.shutdownLsp(lsp);
        return DISPOSED_STATUS;
      }
      const message = error instanceof Error ? error.message : String(error);
      const status: LspServerStatus = { kind: 'startup-failed', error: message };
      this.setStatus(status);
      this.disposeProcess();
      return status;
    }
  }

  private buildInitializeParams(): Record<string, unknown> {
    const rootUri = this.options.workspaceRoot ? pathToFileUri(this.options.workspaceRoot) : null;
    return {
      processId: process.pid,
      clientInfo: { name: 'Lingua', version: '1.0.0' },
      rootUri,
      capabilities: {
        textDocument: {
          definition: { linkSupport: true },
          references: {},
          synchronization: { dynamicRegistration: false },
          publishDiagnostics: { relatedInformation: false },
          completion: {
            completionItem: { snippetSupport: true },
          },
          hover: { contentFormat: ['markdown', 'plaintext'] },
          signatureHelp: {
            signatureInformation: { parameterInformation: { labelOffsetSupport: false } },
          },
        },
        workspace: { configuration: false },
      },
      workspaceFolders: rootUri ? [{ uri: rootUri, name: 'lingua' }] : null,
    };
  }

  private handleExit(
    code: number | null,
    signal: NodeJS.Signals | null,
    gen: number = this.generation
  ): void {
    if (this.disposed || this.generation !== gen) return;
    if (this.currentStatus.kind === 'missing') return;

    const exitDetail = `code=${code ?? 'null'} signal=${signal ?? 'null'}`;

    if (this.restartAttempted) {
      this.setStatus({ kind: 'degraded', error: `${this.config.name} crashed (${exitDetail})` });
      return;
    }

    this.restartAttempted = true;
    this.setStatus({ kind: 'starting' });
    this.clearRestartTimer();
    this.restartTimer = setTimeout(() => {
      this.restartTimer = null;
      if (this.disposed || this.generation !== gen) return;
      this.spawnAndInitializeRecovery(exitDetail, gen).catch((error: unknown) => {
        if (this.disposed || this.generation !== gen) return;
        const reason = error instanceof Error ? error.message : String(error);
        this.setStatus({
          kind: 'degraded',
          error: `${this.config.name} crashed (${exitDetail}) and recovery failed: ${reason}`,
        });
      });
    }, RESTART_BACKOFF_MS);
    this.restartTimer.unref?.();
  }

  private async spawnAndInitializeRecovery(exitDetail: string, gen: number): Promise<void> {
    const binary = await this.config.resolveBinary();
    if (this.disposed || this.generation !== gen) return;
    if (!binary) {
      this.setStatus({
        kind: 'degraded',
        error: `${this.config.name} crashed (${exitDetail}) and binary is no longer available`,
      });
      return;
    }
    const version = binary.prefetchedVersion ?? (await this.config.detectVersion(binary.command));
    if (this.disposed || this.generation !== gen) return;
    if (!version) {
      this.setStatus({
        kind: 'degraded',
        error: `${this.config.name} crashed (${exitDetail}) and could not be re-detected`,
      });
      return;
    }
    await this.spawnAndInitialize(binary.command, version, gen);
  }

  private setStatus(status: LspServerStatus): void {
    this.currentStatus = status;
    try {
      this.options.onStatus?.(status);
    } catch {
      // Keep authoritative state even when an IPC observer is gone.
    }
  }
}
