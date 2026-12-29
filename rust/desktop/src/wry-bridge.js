// Generated from src/preload/wryBridgeEntry.ts via scripts/build-rust-desktop-bridge.mjs. Do not edit by hand.
"use strict";
(() => {
  // src/shared/desktopBridge.ts
  function createDesktopBridge({
    transport,
    platform,
    desktopSmokeEnabled
  }) {
    const { invoke, send, on } = transport;
    const lsp = {
      resolveTarget: (rootId, uri) => invoke("lsp:resolve-target", rootId, uri),
      rust: {
        start: (rootId) => invoke("lsp:rust:start", rootId),
        restart: () => invoke("lsp:rust:restart"),
        stop: () => invoke("lsp:rust:stop"),
        status: () => invoke("lsp:rust:status"),
        request: (method, params) => invoke("lsp:rust:request", method, params),
        notify: (method, params) => {
          send("lsp:rust:notify", method, params);
        },
        onNotification: (callback) => on("lsp:rust:notification", callback),
        onStatusChanged: (callback) => on("lsp:rust:status", callback)
      },
      go: {
        start: (rootId) => invoke("lsp:go:start", rootId),
        restart: () => invoke("lsp:go:restart"),
        stop: () => invoke("lsp:go:stop"),
        status: () => invoke("lsp:go:status"),
        request: (method, params) => invoke("lsp:go:request", method, params),
        notify: (method, params) => {
          send("lsp:go:notify", method, params);
        },
        onNotification: (callback) => on("lsp:go:notification", callback),
        onStatusChanged: (callback) => on("lsp:go:status", callback)
      }
    };
    const http = {
      execute: (runId, request, options) => invoke("http:execute", runId, request, options),
      cancel: (runId) => invoke("http:cancel", runId),
      onProgress: (handler) => on("http:stream-progress", handler)
    };
    const projectTerminal = {
      start: (rootId, columns, rows) => invoke("project-terminal:start", rootId, columns, rows),
      write: (sessionId, data) => invoke("project-terminal:write", sessionId, data),
      resize: (sessionId, columns, rows) => invoke("project-terminal:resize", sessionId, columns, rows),
      stop: (sessionId) => invoke("project-terminal:stop", sessionId),
      ack: (sessionId, charCount) => send("project-terminal:ack", sessionId, charCount),
      onData: (handler) => on("project-terminal:data", handler),
      onExit: (handler) => on("project-terminal:exit", handler)
    };
    const localMcp = {
      getState: () => invoke("local-mcp:get-state"),
      start: (rootId, acknowledgement) => invoke("local-mcp:start", rootId, acknowledgement),
      stop: () => invoke("local-mcp:stop"),
      onStateChanged: (handler) => on("local-mcp:state-changed", handler)
    };
    const pythonDebugger = {
      start: (request) => invoke("debugger:python:start", request),
      command: (sessionId, command) => invoke("debugger:python:command", sessionId, command),
      syncBreakpoints: (sessionId, breakpoints) => invoke("debugger:python:sync-breakpoints", sessionId, breakpoints),
      syncWatches: (sessionId, watches) => invoke("debugger:python:sync-watches", sessionId, watches),
      stop: (sessionId) => invoke("debugger:python:stop", sessionId)
    };
    const goDebugger = {
      start: (request) => invoke("debugger:go:start", request),
      command: (sessionId, command) => invoke("debugger:go:command", sessionId, command),
      syncBreakpoints: (sessionId, breakpoints) => invoke("debugger:go:sync-breakpoints", sessionId, breakpoints),
      syncWatches: (sessionId, watches) => invoke("debugger:go:sync-watches", sessionId, watches),
      stop: (sessionId) => invoke("debugger:go:stop", sessionId)
    };
    const rustDebugger = {
      start: (request) => invoke("debugger:rust:start", request),
      command: (sessionId, command) => invoke("debugger:rust:command", sessionId, command),
      syncBreakpoints: (sessionId, breakpoints) => invoke("debugger:rust:sync-breakpoints", sessionId, breakpoints),
      syncWatches: (sessionId, watches) => invoke("debugger:rust:sync-watches", sessionId, watches),
      stop: (sessionId) => invoke("debugger:rust:stop", sessionId)
    };
    const quickLauncher = {
      get: () => invoke("app:get-global-quick-launcher"),
      set: (config) => invoke("app:set-global-quick-launcher", config),
      onOpen: (callback) => on("app:quick-launcher-open", () => callback())
    };
    const scratchpadPackages = {
      list: () => invoke("dependencies:scratchpad:list"),
      install: (specifiers) => invoke("dependencies:scratchpad:install", specifiers),
      remove: (name) => invoke("dependencies:scratchpad:remove", name),
      clear: () => invoke("dependencies:scratchpad:clear")
    };
    const utilityPopout = {
      open: (utilityId, options) => invoke("utility-popout:open", utilityId, options),
      getState: (utilityId) => invoke("utility-popout:get-state", utilityId),
      setAlwaysOnTop: (alwaysOnTop) => invoke("utility-popout:set-always-on-top", alwaysOnTop),
      focusMain: () => invoke("utility-popout:focus-main"),
      listOpen: () => invoke("utility-popout:list-open"),
      syncTheme: (theme) => send("utility-popout:sync-theme", theme),
      onStateChanged: (callback) => on("utility-popout:state-changed", callback),
      onThemeChanged: (callback) => on("utility-popout:theme-changed", callback),
      onOpenWindowsChanged: (callback) => on("utility-popout:open-windows-changed", callback)
    };
    return {
      platform,
      getSystemLanguages: () => invoke("app:get-system-languages"),
      getAppInfo: () => invoke("app:get-info"),
      openExternal: (url) => invoke("app:open-external", url),
      consumeStorageMigrationNotice: () => invoke("app:consume-storage-migration-notice"),
      consumeRendererRecovery: () => invoke("app:consume-renderer-recovery"),
      http,
      pythonDebugger,
      goDebugger,
      rustDebugger,
      deepLinks: {
        consumePending: () => invoke("app:consume-pending-deep-link"),
        markReady: () => send("app:deep-link-renderer-ready"),
        onLink: (callback) => on("app:deep-link", callback)
      },
      quickLauncher,
      go: {
        detect: (userEnv) => invoke("go:detect", userEnv),
        compile: (sourceCode, userEnv, messages, runId) => invoke("go:compile", sourceCode, userEnv, messages, runId),
        stop: (runId) => invoke("go:stop", runId),
        chooseBinary: () => invoke("go:choose-binary"),
        chosenBinary: () => invoke("go:chosen-binary"),
        clearBinary: () => invoke("go:clear-binary")
      },
      rust: {
        detect: (userEnv) => invoke("rust:detect", userEnv),
        run: (sourceCode, userEnv, messages, runId, edition) => invoke("rust:run", sourceCode, userEnv, messages, runId, edition),
        stop: (runId) => invoke("rust:stop", runId),
        chooseBinary: () => invoke("rust:choose-binary"),
        chosenBinary: () => invoke("rust:chosen-binary"),
        clearBinary: () => invoke("rust:clear-binary")
      },
      ruby: {
        detect: (userEnv, force) => invoke("ruby:detect", userEnv, force),
        run: (source, options) => invoke("ruby:run", source, options),
        stop: (runId) => invoke("ruby:stop", runId)
      },
      node: {
        detect: (userEnv, force) => invoke("node:detect", userEnv, force),
        run: (source, options) => invoke("node:run", source, options),
        stop: (runId) => invoke("node:stop", runId)
      },
      deno: {
        detect: (userEnv, force) => invoke("deno:detect", userEnv, force),
        run: (source, options) => invoke("deno:run", source, options),
        stop: (runId) => invoke("deno:stop", runId)
      },
      bun: {
        detect: (userEnv, force) => invoke("bun:detect", userEnv, force),
        run: (source, options) => invoke("bun:run", source, options),
        stop: (runId) => invoke("bun:stop", runId)
      },
      format: {
        gofmt: (source) => invoke("format:gofmt", source),
        rustfmt: (source, edition) => invoke("format:rustfmt", source, edition),
        python: (source) => invoke("format:python", source)
      },
      consent: {
        set: (value) => invoke("consent:set", value)
      },
      secrets: {
        status: () => invoke("secrets:status"),
        set: (id, value) => invoke("secrets:set", id, value),
        get: (id) => invoke("secrets:get", id),
        delete: (id) => invoke("secrets:delete", id),
        list: (prefix) => invoke("secrets:list", prefix)
      },
      db: {
        catalog: () => invoke("sql-db:catalog"),
        save: (draft, id, password, sshPassword) => invoke("sql-db:save", draft, id, password, sshPassword),
        delete: (id) => invoke("sql-db:delete", id),
        openAdhoc: (draft, password, sshPassword) => invoke("sql-db:open-adhoc", draft, password, sshPassword),
        sessionPassword: (id, password, kind) => invoke("sql-db:session-password", id, password, kind),
        trustHostKey: (host, port, fingerprint) => invoke("sql-db:trust-host-key", host, port, fingerprint),
        sshInfo: (alias) => invoke("sql-db:ssh-info", alias),
        test: (target) => invoke("sql-db:test", target),
        execute: (runId, connectionId, sql, options) => invoke("sql-db:execute", runId, connectionId, sql, options),
        fetch: (runId, limit, maxBytes) => invoke("sql-db:fetch", runId, limit, maxBytes),
        cancel: (runId) => invoke("sql-db:cancel", runId),
        closeRun: (runId) => invoke("sql-db:close-run", runId),
        estimate: (connectionId, sql) => invoke("sql-db:estimate", connectionId, sql),
        pickFile: (kind) => invoke("sql-db:pick-file", kind),
        introspect: (connectionId, request) => invoke("sql-db:introspect", connectionId, request),
        importFile: (source) => invoke("sql-db:import-file", source),
        importEnv: (rootId) => invoke("sql-db:import-env", rootId),
        exportCatalog: () => invoke("sql-db:export"),
        applyEdits: (connectionId, table, changes, confirmName) => invoke("sql-db:apply-edits", connectionId, table, changes, confirmName),
        stageRemote: (request) => invoke("sql-db:stage-remote", request),
        cancelStageRemote: (stageId) => invoke("sql-db:cancel-stage-remote", stageId)
      },
      sqlLocal: {
        status: () => invoke("sql-local:status"),
        open: (persist) => invoke("sql-local:open", persist),
        connect: (engineId) => invoke("sql-local:connect", engineId),
        query: (connectionId, sql) => invoke("sql-local:query", connectionId, sql),
        stream: (connectionId, sql) => invoke("sql-local:stream", connectionId, sql),
        next: (streamId) => invoke("sql-local:next", streamId),
        cancel: (connectionId) => invoke("sql-local:cancel", connectionId),
        closeConnection: (connectionId) => invoke("sql-local:close-connection", connectionId),
        registerFile: (engineId, name, bytes) => invoke("sql-local:register-file", engineId, name, bytes),
        registerEmptyFile: (engineId, name) => invoke("sql-local:register-empty-file", engineId, name),
        dropFile: (engineId, name) => invoke("sql-local:drop-file", engineId, name),
        readFile: (engineId, name) => invoke("sql-local:read-file", engineId, name),
        terminate: (engineId, force) => invoke("sql-local:terminate", engineId, force),
        clearDatabase: () => invoke("sql-local:clear-database"),
        databaseBytes: () => invoke("sql-local:database-bytes"),
        mountedFolder: () => invoke("sql-local:mounted-folder"),
        mountProjectFolder: (rootId) => invoke("sql-local:mount-project", rootId),
        pickMountedFolder: () => invoke("sql-local:pick-folder"),
        unmountFolder: () => invoke("sql-local:unmount-folder")
      },
      env: {
        snapshot: () => invoke("env:snapshot")
      },
      typescript: {
        strip: (code) => invoke("typescript:strip", code)
      },
      projectTests: {
        detect: (rootId) => invoke("project-tests:detect", rootId),
        run: (rootId, framework, runId, scope) => invoke("project-tests:run", rootId, framework, runId, scope),
        stop: (rootId, runId) => invoke("project-tests:stop", rootId, runId),
        onOutput: (handler) => on("project-tests:output", handler)
      },
      projectTerminal,
      localMcp,
      lsp,
      confirmClose: (dirtyFileNames, language) => invoke("app:confirm-close", dirtyFileNames, language),
      confirmCloseTab: (fileName, language) => invoke("app:confirm-close-tab", fileName, language),
      onBeforeClose: (callback) => on("app:before-close", () => callback()),
      forceClose: () => send("app:force-close"),
      cancelClose: () => send("app:cancel-close"),
      fs: {
        selectDirectory: () => invoke("fs:select-directory"),
        selectFile: () => invoke("fs:select-file"),
        saveDialog: (defaultName, defaultDir) => invoke("fs:save-dialog", defaultName, defaultDir),
        reopenRoot: (absolutePath) => invoke("fs:reopen-root", absolutePath),
        reopenFile: (absolutePath) => invoke("fs:reopen-file", absolutePath),
        classifyBlockedPath: (absolutePath) => invoke("fs:classify-blocked-path", absolutePath),
        revokeRoot: (rootId) => invoke("fs:revoke-root", rootId),
        readdir: (rootId, relativePath) => invoke("fs:readdir", rootId, relativePath),
        listAllFiles: (rootId, relativePath) => invoke("fs:listAllFiles", rootId, relativePath),
        searchInFiles: (rootId, relativePath, query, options) => invoke("fs:searchInFiles", rootId, relativePath, query, options),
        replaceInFiles: (rootId, relativePath, query, replacement, options) => invoke("fs:replaceInFiles", rootId, relativePath, query, replacement, options),
        applyReplaceInFile: (rootId, relativePath, query, replacement, options) => invoke("fs:applyReplaceInFile", rootId, relativePath, query, replacement, options),
        stat: (rootId, relativePath) => invoke("fs:stat", rootId, relativePath),
        read: (rootId, relativePath) => invoke("fs:read", rootId, relativePath),
        readBytes: (rootId, relativePath) => invoke("fs:read-bytes", rootId, relativePath),
        write: (rootId, relativePath, content) => invoke("fs:write", rootId, relativePath, content),
        writeDocument: (rootId, relativePath, content, expectedHash) => invoke("fs:write-document", rootId, relativePath, content, expectedHash),
        delete: (rootId, relativePath, isDirectory, language) => invoke("fs:delete", rootId, relativePath, isDirectory, language),
        rename: (rootId, relativeOldPath, newName) => invoke("fs:rename", rootId, relativeOldPath, newName),
        mkdir: (rootId, relativePath) => invoke("fs:mkdir", rootId, relativePath),
        touch: (rootId, relativePath) => invoke("fs:touch", rootId, relativePath),
        revealInFinder: (rootId, relativePath) => invoke("fs:reveal-in-finder", rootId, relativePath),
        exportBundle: (rootId, opts) => invoke("fs:exportBundle", rootId, opts),
        importBundle: (zipBytes) => invoke("fs:importBundle", zipBytes),
        watchStart: (rootId, relativePath) => invoke("fs:watch-start", rootId, relativePath),
        watchStop: (watchId) => invoke("fs:watch-stop", watchId),
        onChanged: (callback) => on("fs:changed", callback),
        onWatcherFailed: (callback) => on("fs:watcher-failed", callback),
        onWatcherDegraded: (callback) => on("fs:watcher-degraded", callback)
      },
      updates: {
        getState: () => invoke("updates:get-state"),
        check: () => invoke("updates:check"),
        restartToApply: () => invoke("updates:restart"),
        onStateChanged: (callback) => on("updates:state-changed", callback)
      },
      plugins: {
        getInstallDirectory: () => invoke("plugins:get-install-directory"),
        list: () => invoke("plugins:list")
      },
      license: {
        getState: () => invoke("license:get-state"),
        applyToken: (token) => invoke("license:apply-token", token),
        clear: () => invoke("license:clear"),
        revalidate: () => invoke("license:revalidate"),
        removeDevice: (deviceIdToRemove) => invoke("license:remove-device", deviceIdToRemove),
        startTrial: (input) => invoke("license:start-trial", input),
        startEducation: (input) => invoke("license:start-education", input),
        renewEducation: (input) => invoke("license:renew-education", input),
        startRecovery: (input) => invoke("license:start-recovery", input)
      },
      desktopSmoke: {
        enabled: desktopSmokeEnabled,
        getConfig: () => invoke("desktop-smoke:get-config"),
        capture: (name) => invoke("desktop-smoke:capture", name),
        writeJsonArtifact: (name, payload) => invoke("desktop-smoke:write-json-artifact", name, payload),
        finish: (success) => send("desktop-smoke:finish", success),
        getOfflineBlocks: () => invoke("desktop-smoke:get-offline-blocks"),
        getMemorySnapshot: () => invoke("desktop-smoke:get-memory-snapshot")
      },
      profile: {
        confirmReplace: (counts, language) => invoke("profile:confirm-replace", counts, language)
      },
      recovery: {
        confirmReset: (scope, language) => invoke("recovery:confirm-reset", scope, language),
        revealFolder: () => invoke("recovery:reveal-folder")
      },
      dependencies: {
        resolveJs: (specifiers, filePath) => invoke("dependencies:js:resolve", specifiers, filePath),
        installJs: (runId, specifiers, filePath) => invoke("dependencies:js:install", runId, specifiers, filePath),
        cancelInstallJs: (runId) => invoke("dependencies:js:install:cancel", runId),
        onInstallLogJs: (handler) => on("dependencies:js:install:log", handler),
        installNative: (language, specifiers, filePath) => invoke("dependencies:native:install", language, specifiers, filePath),
        scratchpad: scratchpadPackages
      },
      git: {
        detect: (folderPath) => invoke("git:detect", folderPath),
        status: (repoRoot, filePath) => invoke("git:status", repoRoot, filePath),
        diff: (repoRoot, filePath) => invoke("git:diff", repoRoot, filePath),
        changes: (repoRoot, folderPath) => invoke("git:changes", repoRoot, folderPath),
        reveal: (repoRoot) => invoke("git:reveal", repoRoot),
        watchHead: (repoRoot) => invoke("git:watch-head", repoRoot),
        unwatchHead: (repoRoot) => invoke("git:unwatch-head", repoRoot),
        onHeadChanged: (handler) => on("git:on-head-changed", handler),
        onHeadWatcherFailed: (handler) => on("git:on-head-watcher-failed", handler),
        onIndexChanged: (handler) => on("git:on-index-changed", handler)
      },
      utilityPopout
    };
  }

  // src/shared/wryDesktopTransport.ts
  var BYTES_TAG = "__linguaBytes";
  function bytesToBase64(bytes) {
    let binary = "";
    const chunkSize = 32768;
    for (let i = 0; i < bytes.length; i += chunkSize) {
      binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
    }
    return btoa(binary);
  }
  function base64ToBytes(encoded) {
    const binary = atob(encoded);
    const out = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i += 1) {
      out[i] = binary.charCodeAt(i);
    }
    return out;
  }
  function encodeWireValue(value) {
    if (value instanceof Uint8Array) {
      return { [BYTES_TAG]: bytesToBase64(value) };
    }
    if (Array.isArray(value)) {
      return value.map(encodeWireValue);
    }
    if (value !== null && typeof value === "object") {
      const out = {};
      for (const [k, v] of Object.entries(value)) {
        if (v !== void 0) {
          Object.defineProperty(out, k, {
            value: encodeWireValue(v),
            enumerable: true,
            writable: true,
            configurable: true
          });
        }
      }
      return out;
    }
    return value;
  }
  function decodeWireValue(value) {
    if (Array.isArray(value)) {
      return value.map(decodeWireValue);
    }
    if (value !== null && typeof value === "object") {
      const keys = Object.keys(value);
      if (keys.length === 1 && keys[0] === BYTES_TAG && typeof value[BYTES_TAG] === "string") {
        return base64ToBytes(value[BYTES_TAG]);
      }
      const out = {};
      for (const [k, v] of Object.entries(value)) {
        Object.defineProperty(out, k, {
          value: decodeWireValue(v),
          enumerable: true,
          writable: true,
          configurable: true
        });
      }
      return out;
    }
    return value;
  }
  function createWryDesktopTransport(postMessage) {
    let nextId = 1;
    const pending = /* @__PURE__ */ new Map();
    const listeners = /* @__PURE__ */ new Map();
    const transport = {
      invoke(channel, ...args) {
        const id = nextId++;
        const frame = {
          kind: "invoke",
          id,
          channel,
          args: args.map(encodeWireValue)
        };
        return new Promise((resolve, reject) => {
          pending.set(id, {
            resolve: (value) => resolve(value),
            reject
          });
          try {
            postMessage(JSON.stringify(frame));
          } catch (error) {
            pending.delete(id);
            reject(error instanceof Error ? error : new Error(String(error)));
          }
        });
      },
      send(channel, ...args) {
        const frame = {
          kind: "send",
          channel,
          args: args.map(encodeWireValue)
        };
        postMessage(JSON.stringify(frame));
      },
      on(channel, callback) {
        let bucket = listeners.get(channel);
        if (!bucket) {
          bucket = /* @__PURE__ */ new Set();
          listeners.set(channel, bucket);
        }
        const wrapped = (payload) => callback(payload);
        bucket.add(wrapped);
        return () => {
          bucket?.delete(wrapped);
          if (bucket && bucket.size === 0) {
            listeners.delete(channel);
          }
        };
      }
    };
    function receive(message) {
      if (message.kind === "response") {
        const entry = pending.get(message.id);
        if (!entry) return;
        pending.delete(message.id);
        if (message.ok) {
          let decoded;
          try {
            decoded = decodeWireValue(message.value);
          } catch (error) {
            entry.reject(error instanceof Error ? error : new Error(String(error)));
            return;
          }
          entry.resolve(decoded);
        } else {
          entry.reject(new Error(message.error));
        }
        return;
      }
      if (message.kind === "push") {
        const bucket = listeners.get(message.channel);
        if (!bucket) return;
        let decoded;
        try {
          decoded = decodeWireValue(message.payload);
        } catch {
          return;
        }
        for (const listener of [...bucket]) {
          try {
            listener(decoded);
          } catch {
          }
        }
      }
    }
    return { transport, receive };
  }
  var ALLOWED_DESKTOP_ORIGINS = /* @__PURE__ */ new Set(["app://lingua", "http://app.localhost"]);
  function isAllowedWryDesktopOrigin(origin) {
    return typeof origin === "string" && ALLOWED_DESKTOP_ORIGINS.has(origin.toLowerCase());
  }
  function installWryDesktopBridge(target, options) {
    if (target.location?.origin !== void 0 && !isAllowedWryDesktopOrigin(target.location.origin)) {
      return null;
    }
    const postMessage = (serialized) => {
      if (!target.ipc || typeof target.ipc.postMessage !== "function") {
        throw new Error("Wry native IPC bridge (window.ipc.postMessage) is unavailable");
      }
      target.ipc.postMessage(serialized);
    };
    const handle = createWryDesktopTransport(postMessage);
    const bootstrap = target.__linguaDesktopBootstrap;
    const platform = options?.platform ?? bootstrap?.platform ?? "darwin";
    const desktopSmokeEnabled = options?.desktopSmokeEnabled ?? bootstrap?.desktopSmokeEnabled ?? false;
    target.__linguaDesktopReceive = handle.receive;
    target.lingua = createDesktopBridge({
      transport: handle.transport,
      platform,
      desktopSmokeEnabled
    });
    return handle;
  }

  // src/preload/wryBridgeEntry.ts
  if (typeof window !== "undefined") {
    installWryDesktopBridge(window);
  }
})();
