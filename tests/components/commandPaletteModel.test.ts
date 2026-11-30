import { describe, expect, it, vi } from 'vitest';
import i18next from 'i18next';
import { BUILT_IN_TEMPLATES } from '../../src/renderer/data/templates';
import type { Snippet } from '../../src/renderer/stores/snippetsStore';
import {
  buildCommandPaletteModel,
  filterCommandPaletteCommands,
} from '../../src/renderer/components/CommandPalette/commandPaletteModel';

describe('buildCommandPaletteModel', () => {
  it('labels Go and Rust templates with the actual platform or local toolchain boundary', () => {
    const go = BUILT_IN_TEMPLATES.find(template => template.language === 'go');
    const rust = BUILT_IN_TEMPLATES.find(template => template.language === 'rust');
    expect(go && rust).toBeTruthy();
    const base = {
      templates: [go!, rust!], snippets: [], createTab: vi.fn(),
      createDefaultTab: vi.fn().mockImplementation((language: string) => ({
        id: language, name: language, language, content: '', isDirty: false,
      })),
      onClose: vi.fn(), t: i18next.t.bind(i18next),
    };
    const desktop = buildCommandPaletteModel({
      ...base, isWebBuild: false,
      nativeLanguageToolchainAvailability: { go: 'missing', rust: 'installed' },
    });
    expect(desktop.find(command => command.id === `tpl-${go!.id}`)?.description).toContain('Install Go to run');
    expect(desktop.find(command => command.id === `tpl-${rust!.id}`)?.description).toContain('Local toolchain ready');
    const web = buildCommandPaletteModel({ ...base, isWebBuild: true });
    expect(web.find(command => command.id === `tpl-${go!.id}`)?.description).toContain('Desktop only');
  });

  it('keeps selection transfers discoverable but disabled without an explicit selection', () => {
    const base = {
      templates: [], snippets: [], activeTab: {
        id: 'tab-1', name: 'main.ts', language: 'typescript' as const,
        content: 'secret', isDirty: false,
      },
      onCopyReference: vi.fn(),
      onCopyWithContext: vi.fn(),
      onClose: vi.fn(),
      t: i18next.t.bind(i18next),
    };
    const without = buildCommandPaletteModel({ ...base, editorSelectionAvailable: false });
    const reference = without.find(command => command.id === 'action-copy-reference');
    const context = without.find(command => command.id === 'action-copy-with-context');
    expect(reference?.disabled).toBe(true);
    expect(context?.disabled).toBe(true);
    reference?.action();
    context?.action();
    expect(base.onCopyReference).not.toHaveBeenCalled();
    expect(base.onCopyWithContext).not.toHaveBeenCalled();

    const withSelection = buildCommandPaletteModel({ ...base, editorSelectionAvailable: true });
    const enabled = withSelection.find(command => command.id === 'action-copy-with-context');
    expect(enabled?.disabled).toBe(false);
    enabled?.action();
    expect(base.onCopyWithContext).toHaveBeenCalledOnce();
  });

  it('explains missing desktop runtimes and routes recovery without changing the mode', () => {
    const onSetRuntimeMode = vi.fn();
    const onMissingNativeRuntime = vi.fn();
    const onClose = vi.fn();
    const commands = buildCommandPaletteModel({
      templates: [],
      snippets: [],
      activeRuntimeMode: 'worker',
      isWebBuild: false,
      nativeRuntimeAvailability: { node: 'missing', deno: 'checking', bun: 'installed' },
      onSetRuntimeMode,
      onMissingNativeRuntime,
      onClose,
      t: i18next.t.bind(i18next),
    });
    const node = commands.find(command => command.id === 'action-runtime-mode-node');
    const deno = commands.find(command => command.id === 'action-runtime-mode-deno');
    const bun = commands.find(command => command.id === 'action-runtime-mode-bun');
    expect(node?.description).toContain('Install Node.js');
    expect(deno?.description).toContain('Checking');
    expect(bun?.description).toContain('Bun');
    node?.action();
    expect(onMissingNativeRuntime).toHaveBeenCalledExactlyOnceWith('node');
    expect(onSetRuntimeMode).not.toHaveBeenCalled();
    expect(onClose).toHaveBeenCalledOnce();
  });

  it('surfaces the project terminal only when the desktop project action is wired', () => {
    const base = {
      templates: [],
      snippets: [],
      onClose: vi.fn(),
      t: i18next.t.bind(i18next),
    };
    expect(
      buildCommandPaletteModel(base).some(command => command.id === 'action-open-project-terminal')
    ).toBe(false);

    const onOpenProjectTerminal = vi.fn();
    const onClose = vi.fn();
    const command = buildCommandPaletteModel({
      ...base,
      onClose,
      onOpenProjectTerminal,
    }).find(entry => entry.id === 'action-open-project-terminal');
    command?.action();

    expect(command?.label).toBe('Open project terminal');
    expect(onClose).toHaveBeenCalledOnce();
    expect(onOpenProjectTerminal).toHaveBeenCalledOnce();
  });

  it('includes template, snippet, and action commands with stable metadata', () => {
    const createTab = vi.fn();
    const setLayoutPreset = vi.fn();
    const onClose = vi.fn();
    const onOpenSettings = vi.fn();
    const onOpenWhatsNew = vi.fn();
    const onStartGuidedTour = vi.fn();
    const onOpenSnippets = vi.fn();
    const checkForUpdates = vi.fn().mockResolvedValue(undefined);
    const restartToApply = vi.fn().mockResolvedValue(true);

    const snippets: Snippet[] = [
      {
        id: 'snippet-1',
        label: 'Fetch helper',
        description: 'Reusable fetch wrapper',
        language: 'typescript',
        code: 'export async function fetcher() {}',
        createdAt: 1,
      },
    ];

    const commands = buildCommandPaletteModel({
      templates: BUILT_IN_TEMPLATES.slice(0, 1),
      snippets,
      updateStatus: 'downloaded',
      createTab,
      createDefaultTab: (language) => ({
        id: `tab-${language}`,
        name: `untitled-${language}`,
        language,
        content: '',
        isDirty: false,
      }),
      setLayoutPreset,
      onClose,
      onOpenSettings,
      onOpenWhatsNew,
      onStartGuidedTour,
      onOpenSnippets,
      checkForUpdates,
      restartToApply,
      t: i18next.t.bind(i18next),
    });

    expect(commands.some((command) => command.category === 'template')).toBe(true);
    expect(commands.some((command) => command.category === 'snippet')).toBe(true);
    expect(commands.some((command) => command.id === 'action-about')).toBe(true);
    expect(commands.some((command) => command.id === 'action-whats-new')).toBe(true);
    expect(commands.some((command) => command.id === 'action-guided-tour')).toBe(true);
    expect(commands.some((command) => command.id === 'action-settings')).toBe(true);

    const templateCommand = commands.find((command) => command.category === 'template');
    const snippetCommand = commands.find((command) => command.category === 'snippet');
    const restartCommand = commands.find(
      (command) => command.id === 'action-restart-update'
    );

    expect(templateCommand?.keywords).toContain(templateCommand?.label.toLowerCase());
    expect(snippetCommand?.keywords).toContain('reusable fetch wrapper');
    expect(restartCommand?.description).toContain('Restart now');
  });

  it('surfaces the benchmark action only when onBenchmarkActiveTab is wired', () => {
    const baseOptions = {
      templates: [],
      snippets: [],
      updateStatus: 'idle' as const,
      createTab: vi.fn(),
      createDefaultTab: (language: string) => ({
        id: `tab-${language}`,
        name: `untitled-${language}`,
        language,
        content: '',
        isDirty: false,
      }),
      setLayoutPreset: vi.fn(),
      onClose: vi.fn(),
      onOpenSettings: vi.fn(),
      onOpenWhatsNew: vi.fn(),
      onStartGuidedTour: vi.fn(),
      onOpenSnippets: vi.fn(),
      checkForUpdates: vi.fn().mockResolvedValue(undefined),
      restartToApply: vi.fn().mockResolvedValue(true),
      t: i18next.t.bind(i18next),
    };

    const withoutBenchmark = buildCommandPaletteModel(baseOptions);
    expect(withoutBenchmark.some((c) => c.id === 'action-benchmark-tab')).toBe(false);

    const onBenchmarkActiveTab = vi.fn();
    const withBenchmark = buildCommandPaletteModel({
      ...baseOptions,
      onBenchmarkActiveTab,
    });
    const benchmark = withBenchmark.find((c) => c.id === 'action-benchmark-tab');
    expect(benchmark).toBeDefined();
    benchmark?.action();
    expect(onBenchmarkActiveTab).toHaveBeenCalledTimes(1);

    const onExplainLastError = vi.fn();
    const withExplain = buildCommandPaletteModel({ ...baseOptions, onExplainLastError });
    expect(buildCommandPaletteModel(baseOptions).some((c) => c.id === 'action-explain-last-error')).toBe(false);
    const explain = withExplain.find((c) => c.id === 'action-explain-last-error');
    expect(explain).toBeDefined();
    expect(explain?.badge).toBeUndefined();
    explain?.action();
    expect(onExplainLastError).toHaveBeenCalledTimes(1);

    const withProExplain = buildCommandPaletteModel({
      ...baseOptions,
      onExplainLastError,
      onExplainSelectedCode: vi.fn(),
      onEditSelectedCode: vi.fn(),
      aiCommandsRequirePro: true,
    });
    expect(withProExplain.find((c) => c.id === 'action-explain-last-error')?.badge).toBe('PRO');
    expect(withProExplain.find((c) => c.id === 'action-explain-selected-code')?.badge).toBe('PRO');
    expect(withProExplain.find((c) => c.id === 'action-edit-selected-code')?.badge).toBe('PRO');

    const onInstallNativeDependencies = vi.fn();
    const withInstall = buildCommandPaletteModel({ ...baseOptions, onInstallNativeDependencies });
    expect(buildCommandPaletteModel(baseOptions).some((c) => c.id === 'action-install-native-deps')).toBe(false);
    const install = withInstall.find((c) => c.id === 'action-install-native-deps');
    expect(install).toBeDefined();
    install?.action();
    expect(onInstallNativeDependencies).toHaveBeenCalledTimes(1);
  });

  it('translates action labels through the provided t function', async () => {
    await i18next.changeLanguage('es');
    try {
      const commands = buildCommandPaletteModel({
        templates: [],
        snippets: [],
        updateStatus: 'idle',
        createTab: vi.fn(),
        createDefaultTab: (language) => ({
          id: `tab-${language}`,
          name: `untitled-${language}`,
          language,
          content: '',
          isDirty: false,
        }),
        setLayoutPreset: vi.fn(),
        onClose: vi.fn(),
        onOpenSettings: vi.fn(),
        onOpenWhatsNew: vi.fn(),
        onStartGuidedTour: vi.fn(),
        onOpenSnippets: vi.fn(),
        checkForUpdates: vi.fn().mockResolvedValue(undefined),
        restartToApply: vi.fn().mockResolvedValue(true),
        t: i18next.t.bind(i18next),
      });

      const settingsCommand = commands.find((c) => c.id === 'action-settings');
      const aboutCommand = commands.find((c) => c.id === 'action-about');
      const whatsNewCommand = commands.find((c) => c.id === 'action-whats-new');
      const guidedTourCommand = commands.find((c) => c.id === 'action-guided-tour');
      expect(aboutCommand?.label).toBe('Acerca de Lingua');
      expect(whatsNewCommand?.label).toBe('Novedades');
      expect(guidedTourCommand?.label).toBe('Iniciar tour guiado');
      expect(settingsCommand?.label).toBe('Abrir configuración');
    } finally {
      await i18next.changeLanguage('en');
    }
  });

  it('keeps template command filenames stable while localizing visible labels', async () => {
    await i18next.changeLanguage('es');
    try {
      const createTab = vi.fn();
      const commands = buildCommandPaletteModel({
        templates: BUILT_IN_TEMPLATES.slice(0, 1),
        snippets: [],
        updateStatus: 'idle',
        createTab,
        createDefaultTab: (language) => ({
          id: `tab-${language}`,
          name: `untitled-${language}`,
          language,
          content: '',
          isDirty: false,
        }),
        setLayoutPreset: vi.fn(),
        onClose: vi.fn(),
        onOpenSettings: vi.fn(),
        onOpenWhatsNew: vi.fn(),
        onStartGuidedTour: vi.fn(),
        onOpenSnippets: vi.fn(),
        checkForUpdates: vi.fn().mockResolvedValue(undefined),
        restartToApply: vi.fn().mockResolvedValue(true),
        t: i18next.t.bind(i18next),
      });

      const templateCommand = commands.find((command) => command.category === 'template');
      expect(templateCommand?.label).toBe('Hola mundo');

      templateCommand?.action();

      expect(createTab).toHaveBeenCalledWith(
        expect.objectContaining({ name: 'Hello World.js', language: 'javascript' })
      );
    } finally {
      await i18next.changeLanguage('en');
    }
  });

  it('indexes templates by the English file stem so they stay findable across locales', async () => {
    await i18next.changeLanguage('es');
    try {
      const commands = buildCommandPaletteModel({
        templates: BUILT_IN_TEMPLATES.slice(0, 1),
        snippets: [],
        updateStatus: 'idle',
        createTab: vi.fn(),
        createDefaultTab: (language) => ({
          id: `tab-${language}`,
          name: `untitled-${language}`,
          language,
          content: '',
          isDirty: false,
        }),
        setLayoutPreset: vi.fn(),
        onClose: vi.fn(),
        onOpenSettings: vi.fn(),
        onOpenWhatsNew: vi.fn(),
        onStartGuidedTour: vi.fn(),
        onOpenSnippets: vi.fn(),
        checkForUpdates: vi.fn().mockResolvedValue(undefined),
        restartToApply: vi.fn().mockResolvedValue(true),
        t: i18next.t.bind(i18next),
      });

      const [templateCommand] = commands;
      expect(templateCommand?.keywords).toContain('hello world');
      expect(templateCommand?.keywords).toContain('hola mundo');
      expect(filterCommandPaletteCommands(commands, 'hello')).toContain(templateCommand);
      expect(filterCommandPaletteCommands(commands, 'hola')).toContain(templateCommand);
    } finally {
      await i18next.changeLanguage('en');
    }
  });

  it('exposes the go-to-symbol action only when the opener is wired in', () => {
    const onOpenGoToSymbol = vi.fn();
    const baseArgs = {
      templates: [],
      snippets: [],
      updateStatus: 'idle' as const,
      createTab: vi.fn(),
      createDefaultTab: (language: string) => ({
        id: `tab-${language}`,
        name: `untitled-${language}`,
        language,
        content: '',
        isDirty: false,
      }),
      setLayoutPreset: vi.fn(),
      onClose: vi.fn(),
      onOpenSettings: vi.fn(),
      onOpenWhatsNew: vi.fn(),
      onStartGuidedTour: vi.fn(),
      onOpenSnippets: vi.fn(),
      checkForUpdates: vi.fn().mockResolvedValue(undefined),
      restartToApply: vi.fn().mockResolvedValue(true),
      t: i18next.t.bind(i18next),
    };

    expect(
      buildCommandPaletteModel(baseArgs).find((c) => c.id === 'action-go-to-symbol')
    ).toBeUndefined();

    const withSymbol = buildCommandPaletteModel({ ...baseArgs, onOpenGoToSymbol });
    const action = withSymbol.find((c) => c.id === 'action-go-to-symbol');
    expect(action).toBeDefined();
    action?.action();
    expect(onOpenGoToSymbol).toHaveBeenCalledOnce();
  });

  it('exposes the project bundle export + import actions only when wired ', () => {
    const onExportProjectBundle = vi.fn();
    const onImportProjectBundle = vi.fn();
    const baseArgs = {
      templates: [],
      snippets: [],
      updateStatus: 'idle' as const,
      createTab: vi.fn(),
      createDefaultTab: (language: string) => ({
        id: `tab-${language}`,
        name: `untitled-${language}`,
        language,
        content: '',
        isDirty: false,
      }),
      setLayoutPreset: vi.fn(),
      onClose: vi.fn(),
      onOpenSettings: vi.fn(),
      onOpenWhatsNew: vi.fn(),
      onStartGuidedTour: vi.fn(),
      onOpenSnippets: vi.fn(),
      checkForUpdates: vi.fn().mockResolvedValue(undefined),
      restartToApply: vi.fn().mockResolvedValue(true),
      t: i18next.t.bind(i18next),
    };

    const withoutBundle = buildCommandPaletteModel(baseArgs);
    expect(
      withoutBundle.find((c) => c.id === 'action-export-project-bundle')
    ).toBeUndefined();
    expect(
      withoutBundle.find((c) => c.id === 'action-import-project-bundle')
    ).toBeUndefined();

    const withBundle = buildCommandPaletteModel({
      ...baseArgs,
      onExportProjectBundle,
      onImportProjectBundle,
    });
    const exportAction = withBundle.find(
      (c) => c.id === 'action-export-project-bundle'
    );
    const importAction = withBundle.find(
      (c) => c.id === 'action-import-project-bundle'
    );
    expect(exportAction).toBeDefined();
    expect(importAction).toBeDefined();
    exportAction?.action();
    importAction?.action();
    expect(onExportProjectBundle).toHaveBeenCalledOnce();
    expect(onImportProjectBundle).toHaveBeenCalledOnce();
  });

  it('exposes Restore last session only when wired AND a snapshot tab exists ', () => {
    const onRestoreSession = vi.fn();
    const baseArgs = {
      templates: [],
      snippets: [],
      updateStatus: 'idle' as const,
      createTab: vi.fn(),
      createDefaultTab: (language: string) => ({
        id: `tab-${language}`,
        name: `untitled-${language}`,
        language,
        content: '',
        isDirty: false,
      }),
      setLayoutPreset: vi.fn(),
      onClose: vi.fn(),
      onOpenSettings: vi.fn(),
      onOpenWhatsNew: vi.fn(),
      onStartGuidedTour: vi.fn(),
      onOpenSnippets: vi.fn(),
      checkForUpdates: vi.fn().mockResolvedValue(undefined),
      restartToApply: vi.fn().mockResolvedValue(true),
      t: i18next.t.bind(i18next),
    };

    // Not wired → hidden.
    expect(
      buildCommandPaletteModel(baseArgs).find((c) => c.id === 'action-restore-session')
    ).toBeUndefined();

    // Wired but no saved tabs → still hidden (never offer to restore nothing).
    expect(
      buildCommandPaletteModel({
        ...baseArgs,
        onRestoreSession,
        savedSessionTabCount: 0,
      }).find((c) => c.id === 'action-restore-session')
    ).toBeUndefined();

    // Wired AND a snapshot exists → surfaced; activating it fires + closes.
    const onClose = vi.fn();
    const restoreCommand = buildCommandPaletteModel({
      ...baseArgs,
      onClose,
      onRestoreSession,
      savedSessionTabCount: 3,
    }).find((c) => c.id === 'action-restore-session');
    expect(restoreCommand).toBeDefined();
    restoreCommand?.action();
    expect(onRestoreSession).toHaveBeenCalledOnce();
    expect(onClose).toHaveBeenCalledOnce();
  });

  it('exposes Toggle inline lint only when wired ', () => {
    const onToggleInlineLint = vi.fn();
    const onClose = vi.fn();
    const baseArgs = {
      templates: [],
      snippets: [],
      updateStatus: 'idle' as const,
      createTab: vi.fn(),
      createDefaultTab: (language: string) => ({
        id: `tab-${language}`,
        name: `untitled-${language}`,
        language,
        content: '',
        isDirty: false,
      }),
      setLayoutPreset: vi.fn(),
      onClose,
      onOpenSettings: vi.fn(),
      onOpenWhatsNew: vi.fn(),
      onStartGuidedTour: vi.fn(),
      onOpenSnippets: vi.fn(),
      checkForUpdates: vi.fn().mockResolvedValue(undefined),
      restartToApply: vi.fn().mockResolvedValue(true),
      t: i18next.t.bind(i18next),
    };

    expect(
      buildCommandPaletteModel(baseArgs).find((c) => c.id === 'action-toggle-inline-lint')
    ).toBeUndefined();

    const command = buildCommandPaletteModel({ ...baseArgs, onToggleInlineLint }).find(
      (c) => c.id === 'action-toggle-inline-lint'
    );
    expect(command).toBeDefined();
    command?.action();
    expect(onToggleInlineLint).toHaveBeenCalledOnce();
    expect(onClose).toHaveBeenCalledOnce();

    // When the active buffer has custom-lint issues, the
    // description previews the count; with zero it stays the plain copy.
    const plain = buildCommandPaletteModel({ ...baseArgs, onToggleInlineLint }).find(
      (c) => c.id === 'action-toggle-inline-lint'
    );
    const withCount = buildCommandPaletteModel({
      ...baseArgs,
      onToggleInlineLint,
      inlineLintActiveIssueCount: 2,
    }).find((c) => c.id === 'action-toggle-inline-lint');
    expect(withCount?.description).toContain('2');
    expect(withCount?.description).not.toBe(plain?.description);
  });

  it('exposes Paste as plain text only when wired ', () => {
    const onPastePlainText = vi.fn();
    const onClose = vi.fn();
    const baseArgs = {
      templates: [],
      snippets: [],
      updateStatus: 'idle' as const,
      createTab: vi.fn(),
      createDefaultTab: (language: string) => ({
        id: `tab-${language}`,
        name: `untitled-${language}`,
        language,
        content: '',
        isDirty: false,
      }),
      setLayoutPreset: vi.fn(),
      onClose,
      onOpenSettings: vi.fn(),
      onOpenWhatsNew: vi.fn(),
      onStartGuidedTour: vi.fn(),
      onOpenSnippets: vi.fn(),
      checkForUpdates: vi.fn().mockResolvedValue(undefined),
      restartToApply: vi.fn().mockResolvedValue(true),
      t: i18next.t.bind(i18next),
    };

    expect(
      buildCommandPaletteModel(baseArgs).find((c) => c.id === 'action-paste-plain-text')
    ).toBeUndefined();

    const command = buildCommandPaletteModel({ ...baseArgs, onPastePlainText }).find(
      (c) => c.id === 'action-paste-plain-text'
    );
    expect(command).toBeDefined();
    command?.action();
    expect(onPastePlainText).toHaveBeenCalledOnce();
    expect(onClose).toHaveBeenCalledOnce();
  });

  it('exposes Pick a color only while answers replace the inline swatches', () => {
    const onPickColor = vi.fn();
    const onClose = vi.fn();
    const baseArgs = {
      templates: [],
      snippets: [],
      updateStatus: 'idle' as const,
      createTab: vi.fn(),
      createDefaultTab: (language: string) => ({ id: `tab-${language}`, name: language, language, content: '', isDirty: false }),
      setLayoutPreset: vi.fn(),
      onClose,
      onOpenSettings: vi.fn(),
      onOpenWhatsNew: vi.fn(),
      onStartGuidedTour: vi.fn(),
      onOpenSnippets: vi.fn(),
      checkForUpdates: vi.fn().mockResolvedValue(undefined),
      restartToApply: vi.fn().mockResolvedValue(true),
      t: i18next.t.bind(i18next),
    };

    expect(buildCommandPaletteModel(baseArgs).find((c) => c.id === 'action-pick-color')).toBeUndefined();
    const command = buildCommandPaletteModel({ ...baseArgs, onPickColor }).find((c) => c.id === 'action-pick-color');
    expect(command?.keywords).toContain('color');
    command?.action();
    expect(onClose).toHaveBeenCalledOnce();
    expect(onPickColor).toHaveBeenCalledOnce();
  });

  it('exposes the project search action only when the opener is wired in', () => {
    const onOpenProjectSearch = vi.fn();
    const baseArgs = {
      templates: [],
      snippets: [],
      updateStatus: 'idle' as const,
      createTab: vi.fn(),
      createDefaultTab: (language: string) => ({
        id: `tab-${language}`,
        name: `untitled-${language}`,
        language,
        content: '',
        isDirty: false,
      }),
      setLayoutPreset: vi.fn(),
      onClose: vi.fn(),
      onOpenSettings: vi.fn(),
      onOpenWhatsNew: vi.fn(),
      onStartGuidedTour: vi.fn(),
      onOpenSnippets: vi.fn(),
      checkForUpdates: vi.fn().mockResolvedValue(undefined),
      restartToApply: vi.fn().mockResolvedValue(true),
      t: i18next.t.bind(i18next),
    };

    const withoutSearch = buildCommandPaletteModel(baseArgs);
    expect(withoutSearch.find((c) => c.id === 'action-project-search')).toBeUndefined();

    const withSearch = buildCommandPaletteModel({
      ...baseArgs,
      onOpenProjectSearch,
    });
    const action = withSearch.find((c) => c.id === 'action-project-search');
    expect(action).toBeDefined();
    action?.action();
    expect(onOpenProjectSearch).toHaveBeenCalledOnce();
  });

  it('exposes developer utility actions only when the opener is wired in', () => {
    const onOpenDeveloperUtility = vi.fn();
    const baseArgs = {
      templates: [],
      snippets: [],
      updateStatus: 'idle' as const,
      createTab: vi.fn(),
      createDefaultTab: (language: string) => ({
        id: `tab-${language}`,
        name: `untitled-${language}`,
        language,
        content: '',
        isDirty: false,
      }),
      setLayoutPreset: vi.fn(),
      onClose: vi.fn(),
      onOpenSettings: vi.fn(),
      onOpenWhatsNew: vi.fn(),
      onStartGuidedTour: vi.fn(),
      onOpenSnippets: vi.fn(),
      checkForUpdates: vi.fn().mockResolvedValue(undefined),
      restartToApply: vi.fn().mockResolvedValue(true),
      t: i18next.t.bind(i18next),
    };

    expect(
      buildCommandPaletteModel(baseArgs).find((c) => c.id === 'action-developer-utility-json')
    ).toBeUndefined();

    const withUtilities = buildCommandPaletteModel({
      ...baseArgs,
      onOpenDeveloperUtility,
    });
    const jsonAction = withUtilities.find((c) => c.id === 'action-developer-utility-json');
    const urlParserAction = withUtilities.find(
      (c) => c.id === 'action-developer-utility-url-parser'
    );

    // Count reflects the DeveloperUtilities catalog length. Bumps when a
    // new utility id is added. The most recent bumps: number-base,
    // beautify-minify, url-parser, string-case, html-entity,
    // string-inspector, qr-code, backslash-escape, random-string,
    // base64-image, lorem-ipsum, svg-to-css, cron-parser, html-to-jsx,
    // curl-to-code, plus the closeout bundle (yaml-json,
    // json-csv, markdown-preview, sql-formatter) — was 29.
    // `utility-pipelines` bumps it to 30; the mock-data
    // generator bumps to 31 with `mock-data`.
    expect(withUtilities.filter((c) => c.id.startsWith('action-developer-utility-'))).toHaveLength(31);
    expect(jsonAction?.label).toBe('Open JSON Formatter');
    expect(urlParserAction?.label).toBe('Open URL Parser');
    expect(urlParserAction?.description).toContain('scheme, host, path, query, and fragment');
    expect(filterCommandPaletteCommands(withUtilities, 'inspect')).toContain(urlParserAction);
    expect(filterCommandPaletteCommands(withUtilities, 'b64')).toContain(
      withUtilities.find((c) => c.id === 'action-developer-utility-base64')
    );
    expect(filterCommandPaletteCommands(withUtilities, 'md')).toContain(
      withUtilities.find((c) => c.id === 'action-developer-utility-markdown-preview')
    );

    jsonAction?.action();
    urlParserAction?.action();
    expect(onOpenDeveloperUtility).toHaveBeenCalledWith('json');
    expect(onOpenDeveloperUtility).toHaveBeenCalledWith('url-parser');

    const regexAction = withUtilities.find(
      (c) => c.id === 'action-developer-utility-regex'
    );
    const colorAction = withUtilities.find(
      (c) => c.id === 'action-developer-utility-color'
    );
    const diffAction = withUtilities.find(
      (c) => c.id === 'action-developer-utility-diff'
    );
    expect(regexAction?.label).toBe('Open Regex Tester');
    expect(colorAction?.label).toBe('Open Color Converter');
    expect(diffAction?.label).toBe('Open Diff Viewer');
  });

  it('keeps the URL Parser palette action discoverable after switching to Spanish', async () => {
    await i18next.changeLanguage('es');
    try {
      const commands = buildCommandPaletteModel({
        templates: [],
        snippets: [],
        updateStatus: 'idle',
        createTab: vi.fn(),
        createDefaultTab: (language) => ({
          id: `tab-${language}`,
          name: `untitled-${language}`,
          language,
          content: '',
          isDirty: false,
        }),
        setLayoutPreset: vi.fn(),
        onClose: vi.fn(),
        onOpenSettings: vi.fn(),
        onOpenWhatsNew: vi.fn(),
        onStartGuidedTour: vi.fn(),
        onOpenSnippets: vi.fn(),
        onOpenDeveloperUtility: vi.fn(),
        checkForUpdates: vi.fn().mockResolvedValue(undefined),
        restartToApply: vi.fn().mockResolvedValue(true),
        t: i18next.t.bind(i18next),
      });

      const urlParserAction = commands.find(
        (command) => command.id === 'action-developer-utility-url-parser'
      );
      expect(urlParserAction?.label).toBe('Abrir analizador de URL');
      expect(filterCommandPaletteCommands(commands, 'analizador')).toContain(urlParserAction);
      expect(filterCommandPaletteCommands(commands, 'inspect')).toContain(urlParserAction);
    } finally {
      await i18next.changeLanguage('en');
    }
  });

  it('exposes the keyboard shortcuts action only when the opener is wired in', () => {
    const onOpenKeyboardShortcuts = vi.fn();
    const baseArgs = {
      templates: [],
      snippets: [],
      updateStatus: 'idle' as const,
      createTab: vi.fn(),
      createDefaultTab: (language: string) => ({
        id: `tab-${language}`,
        name: `untitled-${language}`,
        language,
        content: '',
        isDirty: false,
      }),
      setLayoutPreset: vi.fn(),
      onClose: vi.fn(),
      onOpenSettings: vi.fn(),
      onOpenWhatsNew: vi.fn(),
      onStartGuidedTour: vi.fn(),
      onOpenSnippets: vi.fn(),
      checkForUpdates: vi.fn().mockResolvedValue(undefined),
      restartToApply: vi.fn().mockResolvedValue(true),
      t: i18next.t.bind(i18next),
    };

    expect(
      buildCommandPaletteModel(baseArgs).find((c) => c.id === 'action-keyboard-shortcuts')
    ).toBeUndefined();

    const withShortcuts = buildCommandPaletteModel({
      ...baseArgs,
      onOpenKeyboardShortcuts,
    });
    const action = withShortcuts.find((c) => c.id === 'action-keyboard-shortcuts');
    expect(action).toBeDefined();
    expect(action?.label).toBe('Open keyboard shortcuts');
    action?.action();
    expect(onOpenKeyboardShortcuts).toHaveBeenCalledOnce();
  });

  // `action-toggle-console-rich-rendering` was removed
  // from the palette catalog; rich rendering is baseline and the
  // model no longer exposes the toggle.

  it('exposes language support commands only when wired and preserves overlay ordering', () => {
    const calls: string[] = [];
    const onClose = vi.fn(() => calls.push('close'));
    const onShowLanguageSupport = vi.fn(() => calls.push('show'));
    const onCopyLanguageScorecardMarkdown = vi.fn(() => calls.push('copy'));
    const baseArgs = {
      templates: [],
      snippets: [],
      updateStatus: 'idle' as const,
      createTab: vi.fn(),
      createDefaultTab: (language: string) => ({
        id: `tab-${language}`,
        name: `untitled-${language}`,
        language,
        content: '',
        isDirty: false,
      }),
      setLayoutPreset: vi.fn(),
      onClose,
      onOpenSettings: vi.fn(),
      onOpenWhatsNew: vi.fn(),
      onStartGuidedTour: vi.fn(),
      onOpenSnippets: vi.fn(),
      checkForUpdates: vi.fn().mockResolvedValue(undefined),
      restartToApply: vi.fn().mockResolvedValue(true),
      t: i18next.t.bind(i18next),
    };

    const withoutHandlers = buildCommandPaletteModel(baseArgs);
    expect(
      withoutHandlers.find((command) => command.id === 'action-show-language-support')
    ).toBeUndefined();
    expect(
      withoutHandlers.find(
        (command) => command.id === 'action-copy-language-scorecard-markdown'
      )
    ).toBeUndefined();

    const withHandlers = buildCommandPaletteModel({
      ...baseArgs,
      onShowLanguageSupport,
      onCopyLanguageScorecardMarkdown,
    });
    const show = withHandlers.find(
      (command) => command.id === 'action-show-language-support'
    );
    const copy = withHandlers.find(
      (command) => command.id === 'action-copy-language-scorecard-markdown'
    );

    expect(show?.description).toBe(
      'Open Settings → Languages and scroll to the language support scorecard.'
    );

    show?.action();
    expect(calls).toEqual(['close', 'show']);
    calls.length = 0;

    copy?.action();
    expect(calls).toEqual(['copy', 'close']);
  });

  it('exposes Copy boot timings only when the callback is wired', () => {
    const onCopyBootTimings = vi.fn();
    const onClose = vi.fn();
    const baseArgs: Parameters<typeof buildCommandPaletteModel>[0] = {
      templates: [],
      snippets: [],
      updateStatus: 'idle',
      createTab: vi.fn(),
      createDefaultTab: (language) => ({
        id: `tab-${language}`,
        name: `untitled-${language}`,
        language,
        content: '',
        isDirty: false,
      }),
      setLayoutPreset: vi.fn(),
      onClose,
      onOpenSettings: vi.fn(),
      onOpenWhatsNew: vi.fn(),
      onStartGuidedTour: vi.fn(),
      onOpenSnippets: vi.fn(),
      checkForUpdates: vi.fn().mockResolvedValue(undefined),
      restartToApply: vi.fn().mockResolvedValue(true),
      t: i18next.t.bind(i18next),
    };

    expect(
      buildCommandPaletteModel(baseArgs).find((command) => command.id === 'action-copy-boot-timings')
    ).toBeUndefined();

    const command = buildCommandPaletteModel({
      ...baseArgs,
      onCopyBootTimings,
    }).find((entry) => entry.id === 'action-copy-boot-timings');
    expect(command?.label).toBe('Copy boot timings');
    command?.action();
    expect(onCopyBootTimings).toHaveBeenCalledOnce();
    expect(onClose).toHaveBeenCalledOnce();
  });

  it('exposes the Privacy + Trust dashboard command only when wired and closes first', () => {
    const calls: string[] = [];
    const onClose = vi.fn(() => calls.push('close'));
    const onShowPrivacyDashboard = vi.fn(() => calls.push('privacy'));
    const baseArgs = {
      templates: [],
      snippets: [],
      updateStatus: 'idle' as const,
      createTab: vi.fn(),
      createDefaultTab: (language: string) => ({
        id: `tab-${language}`,
        name: `untitled-${language}`,
        language,
        content: '',
        isDirty: false,
      }),
      setLayoutPreset: vi.fn(),
      onClose,
      onOpenSettings: vi.fn(),
      onOpenWhatsNew: vi.fn(),
      onStartGuidedTour: vi.fn(),
      onOpenSnippets: vi.fn(),
      checkForUpdates: vi.fn().mockResolvedValue(undefined),
      restartToApply: vi.fn().mockResolvedValue(true),
      t: i18next.t.bind(i18next),
    };

    const withoutHandler = buildCommandPaletteModel(baseArgs);
    expect(
      withoutHandler.find((command) => command.id === 'action-show-privacy-dashboard')
    ).toBeUndefined();

    const withHandler = buildCommandPaletteModel({
      ...baseArgs,
      onShowPrivacyDashboard,
    });
    const command = withHandler.find(
      (entry) => entry.id === 'action-show-privacy-dashboard'
    );
    expect(command?.description).toBe(
      'Open Settings on the Privacy tab — local data, Run Ledger, network and recent activity, and the redaction preview.'
    );

    command?.action();
    expect(calls).toEqual(['close', 'privacy']);
  });

  it('exposes the New project from template action only when the opener is wired in', () => {
    const calls: string[] = [];
    const onClose = vi.fn(() => calls.push('close'));
    const onNewProjectFromTemplate = vi.fn(() => calls.push('template'));
    const baseArgs = {
      templates: [],
      snippets: [],
      updateStatus: 'idle' as const,
      createTab: vi.fn(),
      createDefaultTab: (language: string) => ({
        id: `tab-${language}`,
        name: `untitled-${language}`,
        language,
        content: '',
        isDirty: false,
      }),
      setLayoutPreset: vi.fn(),
      onClose,
      onOpenSettings: vi.fn(),
      onOpenWhatsNew: vi.fn(),
      onStartGuidedTour: vi.fn(),
      onOpenSnippets: vi.fn(),
      checkForUpdates: vi.fn().mockResolvedValue(undefined),
      restartToApply: vi.fn().mockResolvedValue(true),
      t: i18next.t.bind(i18next),
    };

    const withoutHandler = buildCommandPaletteModel(baseArgs);
    expect(
      withoutHandler.find(
        (command) => command.id === 'action-new-project-from-template'
      )
    ).toBeUndefined();

    const withHandler = buildCommandPaletteModel({
      ...baseArgs,
      onNewProjectFromTemplate,
    });
    const command = withHandler.find(
      (entry) => entry.id === 'action-new-project-from-template'
    );
    expect(command).toBeDefined();
    expect(command?.keywords).toEqual(
      expect.arrayContaining(['project', 'template', 'scaffold'])
    );
    command?.action();
    // Close the palette first because both surfaces share the same
    // overlay slot; closing after opening would clear the chooser.
    expect(calls).toEqual(['close', 'template']);
  });

  it('exposes the Browse run capsules action only when the opener is wired in ', () => {
    const calls: string[] = [];
    const onClose = vi.fn(() => calls.push('close'));
    const onBrowseCapsules = vi.fn(() => calls.push('browse'));
    const baseArgs = {
      templates: [],
      snippets: [],
      updateStatus: 'idle' as const,
      createTab: vi.fn(),
      createDefaultTab: (language: string) => ({
        id: `tab-${language}`,
        name: `untitled-${language}`,
        language,
        content: '',
        isDirty: false,
      }),
      setLayoutPreset: vi.fn(),
      onClose,
      onOpenSettings: vi.fn(),
      onOpenWhatsNew: vi.fn(),
      onStartGuidedTour: vi.fn(),
      onOpenSnippets: vi.fn(),
      checkForUpdates: vi.fn().mockResolvedValue(undefined),
      restartToApply: vi.fn().mockResolvedValue(true),
      t: i18next.t.bind(i18next),
    };

    const withoutHandler = buildCommandPaletteModel(baseArgs);
    expect(
      withoutHandler.find((command) => command.id === 'action-browse-capsules')
    ).toBeUndefined();

    const withHandler = buildCommandPaletteModel({
      ...baseArgs,
      onBrowseCapsules,
    });
    const command = withHandler.find(
      (entry) => entry.id === 'action-browse-capsules'
    );
    expect(command).toBeDefined();
    expect(command?.keywords).toEqual(
      expect.arrayContaining(['capsule', 'browse', 'list'])
    );
    command?.action();
    expect(calls).toEqual(['close', 'browse']);
  });

  it('exposes the Compare two capsules action only when the opener is wired in', () => {
    const calls: string[] = [];
    const onClose = vi.fn(() => calls.push('close'));
    const onBrowseCapsules = vi.fn(() => calls.push('browse'));
    const baseArgs = {
      templates: [],
      snippets: [],
      updateStatus: 'idle' as const,
      createTab: vi.fn(),
      createDefaultTab: (language: string) => ({
        id: `tab-${language}`,
        name: `untitled-${language}`,
        language,
        content: '',
        isDirty: false,
      }),
      setLayoutPreset: vi.fn(),
      onClose,
      onOpenSettings: vi.fn(),
      onOpenWhatsNew: vi.fn(),
      onStartGuidedTour: vi.fn(),
      onOpenSnippets: vi.fn(),
      checkForUpdates: vi.fn().mockResolvedValue(undefined),
      restartToApply: vi.fn().mockResolvedValue(true),
      t: i18next.t.bind(i18next),
    };

    const withoutHandler = buildCommandPaletteModel(baseArgs);
    expect(
      withoutHandler.find((command) => command.id === 'action-compare-capsules')
    ).toBeUndefined();

    const withHandler = buildCommandPaletteModel({
      ...baseArgs,
      onBrowseCapsules,
    });
    const command = withHandler.find(
      (entry) => entry.id === 'action-compare-capsules'
    );
    expect(command).toBeDefined();
    expect(command?.keywords).toEqual(
      expect.arrayContaining(['capsule', 'compare', 'diff'])
    );
    // Compare opens the browser (selection is inline there). `onClose()`
    // runs FIRST so the capsule-list overlay survives the shared single
    // App overlay slot — mirror of `action-browse-capsules` ordering.
    command?.action();
    expect(calls).toEqual(['close', 'browse']);
  });

  it('keeps matching commands when filtering by keywords, label, or description', () => {
    const commands = [
      {
        id: 'cmd-1',
        category: 'action' as const,
        label: 'Open Settings',
        description: 'Themes and preferences',
        keywords: ['settings', 'theme'],
        action: vi.fn(),
      },
      {
        id: 'cmd-2',
        category: 'snippet' as const,
        label: 'Array utils',
        description: 'Helpers for array transforms',
        keywords: ['snippet', 'helpers'],
        action: vi.fn(),
      },
    ];

    expect(filterCommandPaletteCommands(commands, 'theme')).toEqual([commands[0]]);
    expect(filterCommandPaletteCommands(commands, 'array')).toEqual([commands[1]]);
    expect(filterCommandPaletteCommands(commands, 'transforms')).toEqual([commands[1]]);
    expect(filterCommandPaletteCommands(commands, '')).toEqual(commands);
  });
});

describe('buildCommandPaletteModel — recent runs', () => {
  function buildWithHistory(
    history: Array<{
      id: string;
      language: string;
      status: 'ok' | 'error';
      durationMs: number | null;
      timestamp: number;
    }>,
    onFocusLanguageTab?: (language: string) => void
  ) {
    return buildCommandPaletteModel({
      templates: [],
      snippets: [],
      executionHistory: history,
      onFocusLanguageTab,
      updateStatus: 'idle',
      createTab: vi.fn(),
      createDefaultTab: (language) => ({
        id: `tab-${language}`,
        name: `untitled-${language}`,
        language,
        content: '',
        isDirty: false,
      }),
      setLayoutPreset: vi.fn(),
      onClose: vi.fn(),
      onOpenSettings: vi.fn(),
      onOpenWhatsNew: vi.fn(),
      onStartGuidedTour: vi.fn(),
      onOpenSnippets: vi.fn(),
      checkForUpdates: vi.fn().mockResolvedValue(undefined),
      restartToApply: vi.fn().mockResolvedValue(true),
      t: i18next.t.bind(i18next),
    });
  }

  it('returns no recent-run entries when the history is empty', () => {
    const commands = buildWithHistory([]);
    expect(commands.filter((c) => c.id.startsWith('recent-run-'))).toEqual([]);
  });

  it('caps the recent-run entries at 5 and keeps them newest-first', () => {
    const history = Array.from({ length: 7 }, (_, i) => ({
      id: `e${i}`,
      language: 'javascript',
      status: 'ok' as const,
      durationMs: i,
      timestamp: 1_700_000_000_000 + i * 1000,
    }));
    const commands = buildWithHistory(history);
    const recent = commands.filter((c) => c.id.startsWith('recent-run-'));
    expect(recent).toHaveLength(5);
    // Newest entry (e6) must come first, oldest kept (e2) last.
    expect(recent[0]?.id).toBe('recent-run-e6');
    expect(recent[4]?.id).toBe('recent-run-e2');
  });

  it('includes language, status, and duration in the label for discoverability', () => {
    const commands = buildWithHistory([
      {
        id: 'entry-rust',
        language: 'rust',
        status: 'error',
        durationMs: 42,
        timestamp: 0,
      },
    ]);
    const entry = commands.find((c) => c.id === 'recent-run-entry-rust');
    expect(entry).toBeDefined();
    expect(entry?.label.toLowerCase()).toContain('rust');
    expect(entry?.label.toLowerCase()).toContain('error');
    expect(entry?.label).toContain('42.0 ms');
  });

  it('formats recent-run durations with the shell helper instead of raw floats', () => {
    const commands = buildWithHistory([
      {
        id: 'entry-float',
        language: 'javascript',
        status: 'ok',
        durationMs: 0.2749999761581421,
        timestamp: 0,
      },
    ]);
    const entry = commands.find((c) => c.id === 'recent-run-entry-float');
    expect(entry).toBeDefined();
    expect(entry?.label).toContain('0.3 ms');
    expect(entry?.label).not.toContain('0.2749999761581421');
  });

  it('describes recent-run actions as language-level tab focus, not exact replay', () => {
    const commands = buildWithHistory([
      {
        id: 'entry-js',
        language: 'javascript',
        status: 'ok',
        durationMs: 5,
        timestamp: 0,
      },
    ]);
    const entry = commands.find((c) => c.id === 'recent-run-entry-js');
    expect(entry).toBeDefined();
    expect(entry?.description.toLowerCase()).toContain('open tab');
    expect(entry?.description.toLowerCase()).not.toContain('last ran');
  });

  it('calls onFocusLanguageTab with the entry language when the action fires', () => {
    const focus = vi.fn();
    const commands = buildWithHistory(
      [
        {
          id: 'entry-py',
          language: 'python',
          status: 'ok',
          durationMs: 10,
          timestamp: 0,
        },
      ],
      focus
    );
    commands.find((c) => c.id === 'recent-run-entry-py')?.action();
    expect(focus).toHaveBeenCalledWith('python');
  });
});

describe('buildCommandPaletteModel — timeout actions ', () => {
  function buildTimeoutCommands(args: {
    onSetActiveLanguageTimeoutPreset?: Parameters<
      typeof buildCommandPaletteModel
    >[0]['onSetActiveLanguageTimeoutPreset'];
    activeTimeoutLanguage?: Parameters<
      typeof buildCommandPaletteModel
    >[0]['activeTimeoutLanguage'];
    activeTimeoutPreset?: Parameters<
      typeof buildCommandPaletteModel
    >[0]['activeTimeoutPreset'];
    onRunWithExtendedTimeout?: () => void;
    onClose?: () => void;
  }) {
    return buildCommandPaletteModel({
      templates: [],
      snippets: [],
      onSetActiveLanguageTimeoutPreset: args.onSetActiveLanguageTimeoutPreset,
      activeTimeoutLanguage: args.activeTimeoutLanguage ?? null,
      activeTimeoutPreset: args.activeTimeoutPreset ?? null,
      onRunWithExtendedTimeout: args.onRunWithExtendedTimeout,
      updateStatus: 'idle',
      createTab: vi.fn(),
      createDefaultTab: (language) => ({
        id: `tab-${language}`,
        name: `untitled-${language}`,
        language,
        content: '',
        isDirty: false,
      }),
      setLayoutPreset: vi.fn(),
      onClose: args.onClose ?? vi.fn(),
      onOpenSettings: vi.fn(),
      onOpenWhatsNew: vi.fn(),
      onStartGuidedTour: vi.fn(),
      onOpenSnippets: vi.fn(),
      checkForUpdates: vi.fn().mockResolvedValue(undefined),
      restartToApply: vi.fn().mockResolvedValue(true),
      t: i18next.t.bind(i18next),
    });
  }

  it('hides per-language timeout preset commands without a supported language', () => {
    const commands = buildTimeoutCommands({
      onSetActiveLanguageTimeoutPreset: vi.fn(),
    });

    expect(
      commands.filter((command) => command.id.startsWith('action-set-timeout-'))
    ).toEqual([]);
  });

  it('exposes timeout preset commands for a supported active language', () => {
    const setPreset = vi.fn();
    const onClose = vi.fn();
    const commands = buildTimeoutCommands({
      onSetActiveLanguageTimeoutPreset: setPreset,
      activeTimeoutLanguage: 'javascript',
      activeTimeoutPreset: 'normal',
      onClose,
    });

    const quick = commands.find((command) => command.id === 'action-set-timeout-quick');
    const normal = commands.find(
      (command) => command.id === 'action-set-timeout-normal'
    );

    expect(quick).toBeDefined();
    expect(normal?.description).toBe('Currently selected for this language.');
    quick?.action();
    expect(setPreset).toHaveBeenCalledWith('quick');
    expect(onClose).toHaveBeenCalledOnce();
  });

  it('hides the one-shot extended run action without a supported language', () => {
    const commands = buildTimeoutCommands({
      onRunWithExtendedTimeout: vi.fn(),
    });

    expect(
      commands.find((command) => command.id === 'action-run-with-extended-timeout')
    ).toBeUndefined();
  });

  it('fires the one-shot extended run action for a supported language', () => {
    const runExtended = vi.fn();
    const onClose = vi.fn();
    const commands = buildTimeoutCommands({
      activeTimeoutLanguage: 'python',
      onRunWithExtendedTimeout: runExtended,
      onClose,
    });

    const action = commands.find(
      (command) => command.id === 'action-run-with-extended-timeout'
    );

    expect(action).toBeDefined();
    action?.action();
    expect(runExtended).toHaveBeenCalledOnce();
    expect(onClose).toHaveBeenCalledOnce();
  });
});

describe('buildCommandPaletteModel — compare actions ', () => {
  function buildCompareCommands(args: {
    onToggleCompareWithSnapshot?: () => void;
    activeCompareEnabled?: boolean;
    compareSnapshotAvailable?: boolean;
    compareShowsRuns?: boolean;
    onRecordRun?: () => void;
    onClose?: () => void;
  }) {
    return buildCommandPaletteModel({
      templates: [],
      snippets: [],
      onToggleCompareWithSnapshot: args.onToggleCompareWithSnapshot,
      activeCompareEnabled: args.activeCompareEnabled,
      compareSnapshotAvailable: args.compareSnapshotAvailable,
      compareShowsRuns: args.compareShowsRuns,
      onRecordRun: args.onRecordRun,
      updateStatus: 'idle',
      createTab: vi.fn(),
      createDefaultTab: (language) => ({
        id: `tab-${language}`,
        name: `untitled-${language}`,
        language,
        content: '',
        isDirty: false,
      }),
      setLayoutPreset: vi.fn(),
      onClose: args.onClose ?? vi.fn(),
      onOpenSettings: vi.fn(),
      onOpenWhatsNew: vi.fn(),
      onStartGuidedTour: vi.fn(),
      onOpenSnippets: vi.fn(),
      checkForUpdates: vi.fn().mockResolvedValue(undefined),
      restartToApply: vi.fn().mockResolvedValue(true),
      t: i18next.t.bind(i18next),
    });
  }

  it('hides the compare action when no comparator snapshot is available', () => {
    const commands = buildCompareCommands({
      onToggleCompareWithSnapshot: vi.fn(),
      compareSnapshotAvailable: false,
    });

    expect(
      commands.find(
        (command) => command.id === 'action-toggle-compare-with-snapshot'
      )
    ).toBeUndefined();
  });

  it('offers Record run only when the palette is handed it', () => {
    expect(buildCompareCommands({}).find((command) => command.id === 'action-record-run')).toBeUndefined();
    const onRecordRun = vi.fn();
    const onClose = vi.fn();
    const action = buildCompareCommands({ onRecordRun, onClose }).find((command) => command.id === 'action-record-run');
    expect(action?.label).toBe('Record run');
    action?.action();
    expect(onRecordRun).toHaveBeenCalledOnce();
    expect(onClose).toHaveBeenCalled();
  });

  it('offers the session runs with Compare runs on even without a snapshot', () => {
    const action = buildCompareCommands({
      onToggleCompareWithSnapshot: vi.fn(),
      compareSnapshotAvailable: false,
      compareShowsRuns: true,
    }).find((command) => command.id === 'action-toggle-compare-with-snapshot');
    expect(action?.label).toBe('Toggle session runs');
    expect(action?.description).toBe("Show this session's runs and compare any two.");
  });

  it('shows the compare action and calls the toggle handler when available', () => {
    const toggle = vi.fn();
    const onClose = vi.fn();
    const commands = buildCompareCommands({
      onToggleCompareWithSnapshot: toggle,
      compareSnapshotAvailable: true,
      onClose,
    });

    const action = commands.find(
      (command) => command.id === 'action-toggle-compare-with-snapshot'
    );

    expect(action?.description).toBe(
      'Show the diff against the last successful run on this tab.'
    );
    action?.action();
    expect(toggle).toHaveBeenCalledOnce();
    expect(onClose).toHaveBeenCalledOnce();
  });

  it('flips the compare action description when compare is already enabled', () => {
    const commands = buildCompareCommands({
      onToggleCompareWithSnapshot: vi.fn(),
      activeCompareEnabled: true,
      compareSnapshotAvailable: true,
    });

    expect(
      commands.find(
        (command) => command.id === 'action-toggle-compare-with-snapshot'
      )?.description
    ).toBe('Hide the diff and return the dock to Console.');
  });
});

describe('buildCommandPaletteModel — per-tab recent runs', () => {
  function build(args: {
    history: Array<{
      id: string;
      language: string;
      status: 'ok' | 'error';
      durationMs: number | null;
      timestamp: number;
      tabId?: string;
    }>;
    activeTabId?: string | null;
  }) {
    return buildCommandPaletteModel({
      templates: [],
      snippets: [],
      executionHistory: args.history,
      activeTabId: args.activeTabId ?? null,
      updateStatus: 'idle',
      createTab: vi.fn(),
      createDefaultTab: (language) => ({
        id: `tab-${language}`,
        name: `untitled-${language}`,
        language,
        content: '',
        isDirty: false,
      }),
      setLayoutPreset: vi.fn(),
      onClose: vi.fn(),
      onOpenSettings: vi.fn(),
      onOpenWhatsNew: vi.fn(),
      onStartGuidedTour: vi.fn(),
      onOpenSnippets: vi.fn(),
      checkForUpdates: vi.fn().mockResolvedValue(undefined),
      restartToApply: vi.fn().mockResolvedValue(true),
      t: i18next.t.bind(i18next),
    });
  }

  it('surfaces no per-tab group when activeTabId is omitted', () => {
    const commands = build({
      history: [
        { id: 'a', language: 'javascript', status: 'ok', durationMs: 1, timestamp: 1, tabId: 'tab-1' },
      ],
    });
    expect(commands.filter((c) => c.id.startsWith('recent-run-tab-'))).toEqual([]);
  });

  it('surfaces the per-tab group ABOVE the global group when entries match', () => {
    const commands = build({
      activeTabId: 'tab-1',
      history: [
        { id: 'a', language: 'javascript', status: 'ok', durationMs: 1, timestamp: 1, tabId: 'tab-1' },
        { id: 'b', language: 'python', status: 'ok', durationMs: 2, timestamp: 2 }, // no tabId
      ],
    });
    const ids = commands.map((c) => c.id);
    const tabRunIdx = ids.findIndex((id) => id.startsWith('recent-run-tab-'));
    const globalRunIdx = ids.findIndex((id) => id.startsWith('recent-run-') && !id.startsWith('recent-run-tab-'));
    expect(tabRunIdx).toBeGreaterThanOrEqual(0);
    expect(globalRunIdx).toBeGreaterThanOrEqual(0);
    expect(tabRunIdx).toBeLessThan(globalRunIdx);
  });

  it('per-tab group only includes entries matching the active tab', () => {
    const commands = build({
      activeTabId: 'tab-1',
      history: [
        { id: 'a', language: 'javascript', status: 'ok', durationMs: 1, timestamp: 1, tabId: 'tab-1' },
        { id: 'b', language: 'javascript', status: 'ok', durationMs: 1, timestamp: 2, tabId: 'tab-2' },
      ],
    });
    const tabEntries = commands.filter((c) => c.id.startsWith('recent-run-tab-'));
    expect(tabEntries.map((c) => c.id)).toEqual(['recent-run-tab-a']);
  });

  it('per-tab group is empty when the active tab has no matching history', () => {
    const commands = build({
      activeTabId: 'tab-ghost',
      history: [
        { id: 'a', language: 'javascript', status: 'ok', durationMs: 1, timestamp: 1, tabId: 'tab-1' },
      ],
    });
    expect(commands.filter((c) => c.id.startsWith('recent-run-tab-'))).toEqual([]);
  });
});

describe('buildCommandPaletteModel — re-run last action', () => {
  function buildWith(onRerunLast?: () => void) {
    return buildCommandPaletteModel({
      templates: [],
      snippets: [],
      onRerunLast,
      updateStatus: 'idle',
      createTab: vi.fn(),
      createDefaultTab: (language) => ({
        id: `tab-${language}`,
        name: `untitled-${language}`,
        language,
        content: '',
        isDirty: false,
      }),
      setLayoutPreset: vi.fn(),
      onClose: vi.fn(),
      onOpenSettings: vi.fn(),
      onOpenWhatsNew: vi.fn(),
      onStartGuidedTour: vi.fn(),
      onOpenSnippets: vi.fn(),
      checkForUpdates: vi.fn().mockResolvedValue(undefined),
      restartToApply: vi.fn().mockResolvedValue(true),
      t: i18next.t.bind(i18next),
    });
  }

  it('hides the action when no onRerunLast callback is supplied', () => {
    const commands = buildWith();
    expect(commands.find((c) => c.id === 'action-rerun-last')).toBeUndefined();
  });

  it('exposes the action when onRerunLast is wired and fires the callback on activation', () => {
    const rerun = vi.fn();
    const commands = buildWith(rerun);
    const action = commands.find((c) => c.id === 'action-rerun-last');
    expect(action).toBeDefined();
    expect(action?.label.toLowerCase()).toContain('re-run');
    expect(action?.keywords).toEqual(
      expect.arrayContaining(['rerun', 'replay', 'last', 'recent', 'run'])
    );
    action?.action();
    expect(rerun).toHaveBeenCalledTimes(1);
  });

  it('localizes the rerun label in Spanish', async () => {
    await i18next.changeLanguage('es');
    try {
      const commands = buildWith(() => {});
      const action = commands.find((c) => c.id === 'action-rerun-last');
      expect(action?.label).toBe('Volver a ejecutar lo último');
    } finally {
      await i18next.changeLanguage('en');
    }
  });
});

describe('buildCommandPaletteModel — per-entry replay', () => {
  type HistoryEntry = {
    id: string;
    language: string;
    status: 'ok' | 'error';
    durationMs: number | null;
    timestamp: number;
    snapshot: { code: string; language: string; truncated: boolean } | null;
  };

  function buildWithReplay(
    history: HistoryEntry[],
    onReplayEntry?: (entry: HistoryEntry) => void
  ) {
    return buildCommandPaletteModel({
      templates: [],
      snippets: [],
      executionHistory: history,
      onReplayEntry: onReplayEntry as Parameters<
        typeof buildCommandPaletteModel
      >[0]['onReplayEntry'],
      updateStatus: 'idle',
      createTab: vi.fn(),
      createDefaultTab: (language) => ({
        id: `tab-${language}`,
        name: `untitled-${language}`,
        language,
        content: '',
        isDirty: false,
      }),
      setLayoutPreset: vi.fn(),
      onClose: vi.fn(),
      onOpenSettings: vi.fn(),
      onOpenWhatsNew: vi.fn(),
      onStartGuidedTour: vi.fn(),
      onOpenSnippets: vi.fn(),
      checkForUpdates: vi.fn().mockResolvedValue(undefined),
      restartToApply: vi.fn().mockResolvedValue(true),
      t: i18next.t.bind(i18next),
    });
  }

  function makeEntry(
    id: string,
    snapshot: HistoryEntry['snapshot'],
    overrides?: Partial<HistoryEntry>
  ): HistoryEntry {
    return {
      id,
      language: 'javascript',
      status: 'ok',
      durationMs: 12,
      timestamp: 1_700_000_000_000,
      snapshot,
      ...overrides,
    };
  }

  it('emits no replay commands when onReplayEntry is not wired', () => {
    const commands = buildWithReplay([
      makeEntry('e1', { code: 'x', language: 'javascript', truncated: false }),
    ]);
    expect(commands.filter((c) => c.id.startsWith('action-replay-'))).toEqual([]);
  });

  it('emits no replay commands when no entry has a snapshot', () => {
    const commands = buildWithReplay(
      [makeEntry('e1', null), makeEntry('e2', null)],
      vi.fn()
    );
    expect(commands.filter((c) => c.id.startsWith('action-replay-'))).toEqual([]);
  });

  it('emits one replay command per snapshot-bearing entry, newest-first, capped at 5', () => {
    const history: HistoryEntry[] = Array.from({ length: 7 }, (_, i) =>
      makeEntry(`e${i}`, {
        code: `entry-${i}`,
        language: 'javascript',
        truncated: false,
      }),
    );
    const commands = buildWithReplay(history, vi.fn());
    const replays = commands.filter((c) => c.id.startsWith('action-replay-'));
    expect(replays).toHaveLength(5);
    expect(replays[0]?.id).toBe('action-replay-e6');
    expect(replays[4]?.id).toBe('action-replay-e2');
  });

  it('skips metadata-only entries inside the cap-5 recent-history window', () => {
    const history: HistoryEntry[] = [
      makeEntry('keep-1', { code: 'a', language: 'javascript', truncated: false }),
      makeEntry('skip-2', null),
      makeEntry('keep-3', { code: 'b', language: 'javascript', truncated: false }),
      makeEntry('skip-4', null),
      makeEntry('keep-5', { code: 'c', language: 'javascript', truncated: false }),
    ];
    const commands = buildWithReplay(history, vi.fn());
    const replays = commands.filter((c) => c.id.startsWith('action-replay-'));
    expect(replays.map((c) => c.id)).toEqual([
      'action-replay-keep-5',
      'action-replay-keep-3',
      'action-replay-keep-1',
    ]);
  });

  it('does not backfill stale snapshots from outside the cap-5 recent-history window', () => {
    const history: HistoryEntry[] = [
      makeEntry('stale-1', { code: 'a', language: 'javascript', truncated: false }),
      makeEntry('stale-2', { code: 'b', language: 'javascript', truncated: false }),
      makeEntry('skip-3', null),
      makeEntry('skip-4', null),
      makeEntry('skip-5', null),
      makeEntry('skip-6', null),
      makeEntry('keep-7', { code: 'c', language: 'javascript', truncated: false }),
    ];
    const commands = buildWithReplay(history, vi.fn());
    const replays = commands.filter((c) => c.id.startsWith('action-replay-'));
    expect(replays.map((c) => c.id)).toEqual(['action-replay-keep-7']);
  });

  it('label includes language, status, and duration; description matches the action', () => {
    const commands = buildWithReplay(
      [
        makeEntry(
          'entry-rust',
          { code: 'fn main() {}', language: 'rust', truncated: false },
          { language: 'rust', status: 'error', durationMs: 42 },
        ),
      ],
      vi.fn(),
    );
    const replay = commands.find((c) => c.id === 'action-replay-entry-rust');
    expect(replay).toBeDefined();
    expect(replay?.label.toLowerCase()).toContain('rust');
    expect(replay?.label.toLowerCase()).toContain('error');
    expect(replay?.label).toContain('42.0 ms');
    expect(replay?.description.toLowerCase()).toContain('captured code');
  });

  it('keywords include replay, snapshot, history, reproduce', () => {
    const commands = buildWithReplay(
      [makeEntry('e1', { code: 'x', language: 'javascript', truncated: false })],
      vi.fn(),
    );
    const replay = commands.find((c) => c.id === 'action-replay-e1');
    expect(replay?.keywords).toEqual(
      expect.arrayContaining(['replay', 'snapshot', 'history', 'reproduce']),
    );
  });

  it('activation calls onReplayEntry exactly once with the right entry, then closes the palette', () => {
    const onReplay = vi.fn();
    const onClose = vi.fn();
    const entry = makeEntry('e1', {
      code: 'console.log(1)',
      language: 'javascript',
      truncated: false,
    });
    const commands = buildCommandPaletteModel({
      templates: [],
      snippets: [],
      executionHistory: [entry],
      onReplayEntry: onReplay as Parameters<
        typeof buildCommandPaletteModel
      >[0]['onReplayEntry'],
      updateStatus: 'idle',
      createTab: vi.fn(),
      createDefaultTab: (language) => ({
        id: `tab-${language}`,
        name: `untitled-${language}`,
        language,
        content: '',
        isDirty: false,
      }),
      setLayoutPreset: vi.fn(),
      onClose,
      onOpenSettings: vi.fn(),
      onOpenWhatsNew: vi.fn(),
      onStartGuidedTour: vi.fn(),
      onOpenSnippets: vi.fn(),
      checkForUpdates: vi.fn().mockResolvedValue(undefined),
      restartToApply: vi.fn().mockResolvedValue(true),
      t: i18next.t.bind(i18next),
    });
    commands.find((c) => c.id === 'action-replay-e1')?.action();
    expect(onReplay).toHaveBeenCalledTimes(1);
    expect(onReplay).toHaveBeenCalledWith(entry);
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('localizes the replay label in Spanish (tuteo)', async () => {
    await i18next.changeLanguage('es');
    try {
      const commands = buildWithReplay(
        [
          makeEntry('e1', {
            code: 'console.log(1)',
            language: 'javascript',
            truncated: false,
          }),
        ],
        vi.fn(),
      );
      const replay = commands.find((c) => c.id === 'action-replay-e1');
      expect(replay?.label).toContain('Reproduce la ejecución');
      expect(replay?.description).toContain('código guardado');
    } finally {
      await i18next.changeLanguage('en');
    }
  });

  it('exposes onboarding replay commands and closes before resetting a stage', () => {
    const calls: string[] = [];
    const commands = buildCommandPaletteModel({
      templates: [],
      snippets: [],
      updateStatus: 'idle',
      createTab: vi.fn(),
      createDefaultTab: (language) => ({
        id: `tab-${language}`,
        name: `untitled-${language}`,
        language,
        content: '',
        isDirty: false,
      }),
      setLayoutPreset: vi.fn(),
      onClose: () => calls.push('close'),
      onOpenSettings: vi.fn(),
      onOpenWhatsNew: vi.fn(),
      onStartGuidedTour: vi.fn(),
      onOpenSnippets: vi.fn(),
      checkForUpdates: vi.fn().mockResolvedValue(undefined),
      restartToApply: vi.fn().mockResolvedValue(true),
      onReplayOnboardingWelcome: () => calls.push('welcome'),
      onReplayOnboardingFirstRun: () => calls.push('first-run'),
      onReplayOnboardingFirstSnippet: () => calls.push('first-snippet'),
      t: i18next.t.bind(i18next),
    });

    expect(
      commands.find((c) => c.id === 'action-replay-onboarding-welcome')?.label
    ).toBe('Re-arm onboarding welcome scratchpad');
    expect(
      commands.find((c) => c.id === 'action-replay-onboarding-first-run')
    ).toBeDefined();
    expect(
      commands.find((c) => c.id === 'action-replay-onboarding-first-snippet')
    ).toBeDefined();

    commands.find((c) => c.id === 'action-replay-onboarding-welcome')?.action();
    commands.find((c) => c.id === 'action-replay-onboarding-first-run')?.action();
    commands
      .find((c) => c.id === 'action-replay-onboarding-first-snippet')
      ?.action();

    expect(calls).toEqual([
      'close',
      'welcome',
      'close',
      'first-run',
      'close',
      'first-snippet',
    ]);
  });
});

describe('buildCommandPaletteModel — Toggle Vim mode', () => {
  function buildWithVimToggle(args: {
    onToggleVimMode?: () => void;
    vimModeEnabled?: boolean;
  }) {
    return buildCommandPaletteModel({
      templates: [],
      snippets: [],
      onToggleVimMode: args.onToggleVimMode,
      vimModeEnabled: args.vimModeEnabled,
      updateStatus: 'idle',
      createTab: vi.fn(),
      createDefaultTab: (language) => ({
        id: `tab-${language}`,
        name: `untitled-${language}`,
        language,
        content: '',
        isDirty: false,
      }),
      setLayoutPreset: vi.fn(),
      onClose: vi.fn(),
      onOpenSettings: vi.fn(),
      onOpenWhatsNew: vi.fn(),
      onStartGuidedTour: vi.fn(),
      onOpenSnippets: vi.fn(),
      checkForUpdates: vi.fn().mockResolvedValue(undefined),
      restartToApply: vi.fn().mockResolvedValue(true),
      t: i18next.t.bind(i18next),
    });
  }

  it('hides the toggle command when onToggleVimMode is not wired', () => {
    const commands = buildWithVimToggle({});
    expect(commands.find((c) => c.id === 'action-toggle-vim-mode')).toBeUndefined();
  });

  it('exposes the toggle command and fires the callback on activation', () => {
    const toggle = vi.fn();
    const commands = buildWithVimToggle({ onToggleVimMode: toggle, vimModeEnabled: false });
    const action = commands.find((c) => c.id === 'action-toggle-vim-mode');
    expect(action).toBeDefined();
    expect(action?.label).toBe('Toggle Vim mode');
    expect(action?.keywords).toEqual(
      expect.arrayContaining(['vim', 'mode', 'keybindings', 'editor', 'toggle'])
    );
    action?.action();
    expect(toggle).toHaveBeenCalledTimes(1);
  });

  it('flips the description text based on the current vimModeEnabled flag', () => {
    const commandsOff = buildWithVimToggle({
      onToggleVimMode: vi.fn(),
      vimModeEnabled: false,
    });
    const commandsOn = buildWithVimToggle({
      onToggleVimMode: vi.fn(),
      vimModeEnabled: true,
    });
    const off = commandsOff.find((c) => c.id === 'action-toggle-vim-mode');
    const on = commandsOn.find((c) => c.id === 'action-toggle-vim-mode');
    expect(off?.description.toLowerCase()).toContain('turn on');
    expect(on?.description.toLowerCase()).toContain('turn off');
  });

  it('localizes the label and descriptions in tuteo Spanish', async () => {
    await i18next.changeLanguage('es');
    try {
      const offCommands = buildWithVimToggle({
        onToggleVimMode: vi.fn(),
        vimModeEnabled: false,
      });
      const onCommands = buildWithVimToggle({
        onToggleVimMode: vi.fn(),
        vimModeEnabled: true,
      });
      const off = offCommands.find((c) => c.id === 'action-toggle-vim-mode');
      const on = onCommands.find((c) => c.id === 'action-toggle-vim-mode');
      expect(off?.label).toBe('Alternar modo Vim');
      expect(off?.description).toContain('Activa los atajos de Vim');
      expect(on?.description).toContain('Desactiva los atajos de Vim');
    } finally {
      await i18next.changeLanguage('en');
    }
  });
});

describe('buildCommandPaletteModel — onShowDependencies', () => {
  function buildMinimalArgs(overrides: Partial<Parameters<typeof buildCommandPaletteModel>[0]> = {}) {
    return {
      templates: BUILT_IN_TEMPLATES.slice(0, 1),
      snippets: [] as Snippet[],
      updateStatus: 'idle' as const,
      createTab: vi.fn(),
      createDefaultTab: (language: string) => ({
        id: `tab-${language}`,
        name: `untitled-${language}`,
        language,
        content: '',
        isDirty: false,
      }),
      setLayoutPreset: vi.fn(),
      onClose: vi.fn(),
      onOpenSettings: vi.fn(),
      onOpenWhatsNew: vi.fn(),
      onStartGuidedTour: vi.fn(),
      onOpenSnippets: vi.fn(),
      checkForUpdates: vi.fn().mockResolvedValue(undefined),
      restartToApply: vi.fn().mockResolvedValue(true),
      t: i18next.t.bind(i18next),
      ...overrides,
    };
  }

  it('hides the entry when the callback is omitted (model stays honest)', () => {
    const commands = buildCommandPaletteModel(buildMinimalArgs());
    expect(
      commands.some((c) => c.id === 'action-show-dependencies')
    ).toBe(false);
  });

  it('exposes the entry when the callback is wired and closes the palette before firing it', () => {
    const onShow = vi.fn();
    const onClose = vi.fn();
    const commands = buildCommandPaletteModel(
      buildMinimalArgs({ onShowDependencies: onShow, onClose })
    );
    const entry = commands.find((c) => c.id === 'action-show-dependencies');
    expect(entry).toBeDefined();
    expect(entry?.keywords).toEqual(
      expect.arrayContaining([
        'dependencies',
        'imports',
        'paquetes',
        'pip',
        'npm',
      ])
    );
    entry?.action();
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(onShow).toHaveBeenCalledTimes(1);
    // Overlay survival: close MUST fire before the show callback so
    // the new overlay claims the App state slot after the palette
    // releases it.
    expect(onClose.mock.invocationCallOrder[0]).toBeLessThan(
      onShow.mock.invocationCallOrder[0]
    );
  });

  it('localises the label in Spanish (tuteo)', async () => {
    await i18next.changeLanguage('es');
    try {
      const commands = buildCommandPaletteModel(
        buildMinimalArgs({ onShowDependencies: vi.fn() })
      );
      const entry = commands.find((c) => c.id === 'action-show-dependencies');
      expect(entry?.label).toBe('Mostrar las dependencias');
    } finally {
      await i18next.changeLanguage('en');
    }
  });
});

// `action-toggle-output-source-mapping` was removed from
// the palette catalog (output→source linking is baseline; per-file
// `// @origin off` directive remains the user-controlled escape).


describe('filterCommandPaletteCommands ranking', () => {
  const entry = (
    id: string,
    category: 'action' | 'snippet' | 'template',
    label: string,
    description = ''
  ) => ({ id, category, label, description, keywords: [] as string[], action: () => {} });

  it('ranks the action that opens a surface above a same-named template', () => {
    // The observed case: typing "HTTP" surfaced the `Fetch HTTP` code template
    // above `Open HTTP workspace`, because filtering preserved assembly order.
    const ranked = filterCommandPaletteCommands(
      [
        entry('tpl', 'template', 'Fetch HTTP', 'Fetch data from a public API'),
        entry('cmd', 'action', 'Open HTTP workspace', 'Send HTTP requests'),
      ],
      'HTTP'
    );
    expect(ranked.map(c => c.id)).toEqual(['cmd', 'tpl']);
  });

  it('prefers a label hit over a description-only hit inside a category', () => {
    const ranked = filterCommandPaletteCommands(
      [
        entry('desc', 'action', 'Open something', 'mentions sql in passing'),
        entry('label', 'action', 'Open SQL workspace', ''),
      ],
      'sql'
    );
    expect(ranked.map(c => c.id)).toEqual(['label', 'desc']);
  });

  it('keeps assembly order for entries that rank equally', () => {
    const ranked = filterCommandPaletteCommands(
      [entry('first', 'action', 'Run alpha'), entry('second', 'action', 'Run beta')],
      'run'
    );
    expect(ranked.map(c => c.id)).toEqual(['first', 'second']);
  });

  it('leaves an empty query untouched', () => {
    const input = [entry('tpl', 'template', 'T'), entry('cmd', 'action', 'C')];
    expect(filterCommandPaletteCommands(input, '  ')).toBe(input);
  });
});
