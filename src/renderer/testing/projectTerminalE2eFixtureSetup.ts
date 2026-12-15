/** Deterministic browser fixture for bilingual integrated-terminal UI evidence. */

import { asRootId } from '../../shared/fs/brandedIds';
import type { ProjectTerminalExitEvent } from '../../shared/projectTerminal';
import { useProjectStore } from '../stores/projectStore';
import { useProjectTerminalStore } from '../stores/projectTerminalStore';
import { projectTerminalStream } from '../stores/projectTerminalStream';
import { useSettingsStore } from '../stores/settingsStore';
import { useUIStore } from '../stores/uiStore';

const rootId = asRootId('e2e-project-terminal-root');

export function prepareProjectTerminalE2eFixture(): void {
  let dataListener: ((event: { sessionId: string; data: string }) => void) | null = null;
  let exitListener: ((event: ProjectTerminalExitEvent) => void) | null = null;
  let nextSessionIndex = 0;
  const activeSessions = new Set<string>();

  const transcripts = [
    '\u001b[36m$\u001b[0m git status -sb\r\n## \u001b[32mmain\u001b[0m...\u001b[31morigin/main\u001b[0m\r\n \u001b[31mM\u001b[0m src/cart/total.ts\r\n' +
      '\u001b[36m$\u001b[0m pnpm vitest run\r\n' +
      ' \u001b[32m✓\u001b[0m src/cart/tax.test.ts \u001b[2m(2 tests) 3ms\u001b[0m\r\n' +
      ' \u001b[32m✓\u001b[0m src/cart/total.test.ts \u001b[2m(3 tests) 4ms\u001b[0m\r\n' +
      ' \u001b[32m✓\u001b[0m src/checkout/shipping.test.ts \u001b[2m(1 test) 2ms\u001b[0m\r\n\r\n' +
      ' \u001b[2mTest Files\u001b[0m  \u001b[32m3 passed\u001b[0m (3)\r\n' +
      '      \u001b[2mTests\u001b[0m  \u001b[32m6 passed\u001b[0m (6)\r\n\r\n' +
      '\u001b[36m$\u001b[0m node --version\r\nv26.13.1\r\n' +
      '\u001b[32mProject terminal ready\u001b[0m\r\n',
    '\u001b[36m$\u001b[0m pnpm dev\r\n' +
      '  \u001b[32mVITE v8.2.4\u001b[0m  ready in 148 ms\r\n' +
      '  ➜  Local:   \u001b[36mhttp://localhost:5173/\u001b[0m\r\n' +
      '  \u001b[2mwatching src/ for changes…\u001b[0m\r\n',
    '\u001b[36m$\u001b[0m pnpm run typecheck\r\n' +
      ' \u001b[32m✓\u001b[0m tsc --noEmit (0 errors)\r\n',
    '\u001b[36m$\u001b[0m git log -n 2 --oneline\r\n' +
      '\u001b[33m956d1b8\u001b[0m feat(terminal): sync theme and typography\r\n' +
      '\u001b[33mae5ad34\u001b[0m feat(terminal): add scrollback search\r\n',
  ];

  window.lingua = {
    ...window.lingua,
    projectTerminal: {
      start: async () => {
        if (activeSessions.size >= 4) {
          return { ok: false, reason: 'session-limit' } as const;
        }
        const index = nextSessionIndex++;
        const sessionId = `e2e-project-terminal-session-${index + 1}`;
        activeSessions.add(sessionId);
        const transcript = transcripts[index % transcripts.length]!;
        setTimeout(() => {
          if (!activeSessions.has(sessionId)) return;
          dataListener?.({ sessionId, data: transcript });
        }, 20);
        return { ok: true, sessionId, shellName: 'zsh' } as const;
      },
      write: async () => ({ written: true }),
      resize: async () => ({ resized: true }),
      ack: () => undefined,
      stop: async (targetSessionId: string) => {
        activeSessions.delete(targetSessionId);
        exitListener?.({
          sessionId: targetSessionId,
          exitCode: null,
          signal: null,
          reason: 'stopped',
        });
        return { stopped: true };
      },
      onData: handler => {
        dataListener = handler;
        return () => {
          if (dataListener === handler) dataListener = null;
        };
      },
      onExit: handler => {
        exitListener = handler;
        return () => {
          if (exitListener === handler) exitListener = null;
        };
      },
    },
  };

  useProjectStore.setState({
    currentProject: {
      id: 'e2e-project-terminal',
      name: 'polyglot-checkout',
      rootPath: '/Users/demo/polyglot-checkout',
      openedAt: 1,
      rootId,
    },
    nodes: [],
  });
  const params = new URLSearchParams(window.location.search);
  const themeParam = params.get('theme');
  const appearancePatch =
    themeParam === 'paper'
      ? { theme: 'light' as const, editorTheme: 'lingua-paper' }
      : themeParam === 'light'
        ? { theme: 'light' as const, editorTheme: 'lingua-light' }
        : themeParam === 'dark'
          ? { theme: 'dark' as const, editorTheme: 'lingua-dark' }
          : { theme: 'dark' as const, editorTheme: 'lingua-ink' };
  const fontSizeParam = Number(params.get('fontSize'));
  useSettingsStore.setState({
    nativeExecutionAcknowledged: true,
    ...appearancePatch,
    ...(Number.isFinite(fontSizeParam) && fontSizeParam >= 10 && fontSizeParam <= 32
      ? { fontSize: fontSizeParam }
      : {}),
  });
  useUIStore.setState({
    activeBottomPanel: 'project-terminal',
    consoleVisible: true,
  });
  projectTerminalStream.clearAll();
  useProjectTerminalStore.setState({
    rootId,
    projectName: 'polyglot-checkout',
    sessions: [],
    activeSessionId: null,
    status: 'idle',
    sessionId: null,
    shellName: null,
    exit: null,
    error: null,
  });
}
