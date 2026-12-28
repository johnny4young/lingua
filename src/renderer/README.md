# Renderer Reference

This is a **reference + explanation** page for Lingua's renderer. Use it as the fastest way to answer:

- where a UI feature should live
- which store or hook owns a behavior
- where to change shared styling
- what to update together when renderer behavior changes

For the project/file-system lifecycle and Electron IPC bridge, see [ARCHITECTURE.md](../../docs/ARCHITECTURE.md).

## Entry points

| File                                                                           | Responsibility                                                   |
| ------------------------------------------------------------------------------ | ---------------------------------------------------------------- |
| [main.tsx](main.tsx)   | React bootstrap, i18n/theme startup, app mount                   |
| [App.tsx](App.tsx)     | Top-level shell orchestration and modal wiring                   |
| [index.css](index.css) | Global design tokens, shell primitives, shared component classes |
| [monaco.ts](monaco.ts) | Monaco workers + lazy per-language registration via `registerLanguageOnce`: JS/TS pre-registered, every other language's tokenizer + providers load on first activation |

## Folder map

| Path                                                                                | What belongs there                                                        |
| ----------------------------------------------------------------------------------- | ------------------------------------------------------------------------- |
| [`components/`](components) | User-visible UI grouped by feature surface                                |
| [`stores/`](stores)         | Zustand stores and pure helpers that own renderer state                   |
| [`hooks/`](hooks)           | React hooks that coordinate stores, runners, shortcuts, and shell effects |
| [`runners/`](runners)       | Language-specific execution adapters and result shaping                   |
| [`runtime/`](runtime)       | Cross-surface runtime orchestration: manual run, notebooks, debugger, HTTP/SQL clients, capsule builders |
| [`services/`](services)     | Renderer-side HTTP clients for license, trial, education, recovery, update, and web dependency flows, plus the desktop secret-vault bridge |
| [`languageSupport/`](languageSupport) | Declarative editor/language descriptors consumed by Monaco and language intelligence |
| [`languageIntelligence/`](languageIntelligence) | Renderer adapters for diagnostics, completion, hover, and signature help; `lspRequest.ts` unwraps the shared IPC Result once |
| [`lint/`](lint)             | Inline-lint rules + quick-fix provider Monaco's TS worker does not cover |
| [`clipboard/`](clipboard)   | Smart-paste detectors + intent router that delegate pasted artifacts to existing importers |
| [`validation/`](validation) | Validate-only document checks for non-runnable development files          |
| [`workers/`](workers)       | Stable Web Worker entrypoints with protocol, execution, serialization, and runtime-adapter modules for JS/TS/Python, plus Go/Ruby and background compute workers |
| [`utils/`](utils)           | Framework-agnostic helpers and renderer-specific utilities                |
| [`data/`](data)             | Static templates and catalog data                                         |
| [`i18n/`](i18n)             | Async translation bootstrap: English is initial; Spanish loads on demand before mount/language change |
| [`components/Editor/editorThemes.ts`](components/Editor/editorThemes.ts) | Monaco/editor theme definitions                              |
| [`plugins/`](plugins)       | Renderer-side plugin catalog, diagnostics, and safe runtime hooks         |
| [`onboarding/`](onboarding) | First-run scratchpad seed and guided-start helpers                        |
| [`testing/`](testing)       | Test-only renderer harness helpers                                        |
| [`types/`](types)           | Compatibility facade plus direct language, editor, console, execution, and settings type leaves; production code imports leaves, not the facade |
| [`devShowcase/`](devShowcase) | Local visual/system showcase utilities, not product runtime code        |

The SQL client in [`runtime/duckdbClient.ts`](runtime/duckdbClient.ts) owns
queries and persistence policy. Its small
[`runtime/duckdbEngineLifecycle.ts`](runtime/duckdbEngineLifecycle.ts) helper
owns only engine generations and serialized release; keep OPFS cleanup inside
that release transition so a new engine cannot reopen partially cleared data.
Persistent startup and ownership of a worker discarded before a clean memory
fallback live in runtime/duckdbPersistence.ts; only the active DB/WAL pair can
be preregistered, and other tabs’ locks are never removed or bypassed.
Full-result export (`COPY … TO` a virtual file, or rows through the result
cursor) lives in [`runtime/duckdbExport.ts`](runtime/duckdbExport.ts), and
foreign-key metadata in [`runtime/sqlForeignKeys.ts`](runtime/sqlForeignKeys.ts).
Database connections run through
[`runtime/sqlRemote.ts`](runtime/sqlRemote.ts), which sends one statement at a
time through `sqlDbBridge()` and pages the rest of a result through the same
`SqlResultCursor`: on desktop the bridge is `window.lingua.db` (main's SQL
host), on web [`runtime/sqlWebDb.ts`](runtime/sqlWebDb.ts) (Turso and Neon for
the tab, secrets in module memory). Anything
that re-runs a result on DuckDB (Profile, Save as table, full export) checks the
response's `engine` first; Copy to Local
([`runtime/sqlCopyToLocal.ts`](runtime/sqlCopyToLocal.ts)) is the one hand-off
for a connection's result, re-running it on the connection and filling a new
Local table. Staged row edits on an Explorer table (Labs) keep
their state in [`hooks/useSqlRowEdits.ts`](hooks/useSqlRowEdits.ts), with the
overlay rows and change set in `components/SqlWorkspace/sqlRowEditModel.ts`;
Commit goes through the same bridge's `applyEdits` on a connection and
[`runtime/sqlLocalEdits.ts`](runtime/sqlLocalEdits.ts) on Local.

The run controls live in `CommandBar`, one 48 px row that replaces `AppChrome`
and keeps its `app-chrome` landmarks: brand and file on the left, then
a context chip and one filled verb, autosave, the command icons, the license
badge and Settings. Surfaces fill the context and verb from where their state
lives: `<CommandBarSlot slot="context" | "verb">` (`components/Chrome/CommandBarSlot.tsx`)
portals into the bar's hosts, the highest-priority, latest claim wins, and an
empty slot falls back to the code controls (language, runtime, Run). The SQL
connection picker and Run statement, the HTTP environment and Send, the notebook
cell and Run cell, and Run pipeline all render this way; a modal scope keeps a
slot inline and a hidden workspace scope drops it. **Undock** in the More
actions menu brings back the draggable `FloatingActionPill` (persisted in
`uiStore.commandBarDocked`); `AppLayout` then restores `AppChrome` and reserves a
row below it so the pill never covers the editor tab strip, and **Dock** puts the
controls back. Presenter mode keeps the bar and drops the controls. The More
actions menu is always present; at narrow widths it also takes the secondary
commands and Settings, while Run, language, and runtime remain directly available.
At the smallest widths the language chip keeps its full accessible name but
uses its short badge rather than a long visible language label.
`useDraggable` clamps its position against the rendered pill size after mount
and whenever the element or viewport changes; the width hint only guards the
first render before a DOM measurement exists.

All output lives in one results dock (`Layout/BottomPanel.tsx`) below the
full-width editor. Its tab row always lists Console; Input, Compare, Timeline
(after a Record run), Variables,
Tests and Terminal (desktop, with a project open), Debugger, Browser preview,
Dependencies, Git diff and Recipe join it once they apply (`Layout/dockTabs.ts`, gated by `hooks/useLayoutAvailability.ts`),
and carries auto-log, capsule export and share, read from one action model
(`hooks/useDockActions.ts`) by the inline row and the compact dock's menu. Tabs that do not fit move into
More (`Layout/useDockRowFit.ts`, `Layout/DockTabsMore.tsx`), least picked first
(`Layout/dockTabUse.ts`). On a dock at least
`DOCK_SPLIT_MIN_WIDTH` wide, Tests and Terminal share the body side by side
(`isDockSplit`); narrower, the one not picked stays mounted but hidden, so
crossing that width never remounts either. While Tests is on screen the left column is the Tests meter
(`ProjectTests/TestsMeter.tsx`, runs from `projectTestStore.runs`) and the tab
row adds its filter and Run all tests (`ProjectTests/TestsDockControls.tsx`).
Otherwise a code tab adds the run meter
(`RunMeter/RunMeter.tsx`) at the dock's left: state, elapsed time, the tab's
session runs from `resultStore.tabRuns` (dropped when the tab closes), Recent runs, execution history and
Compare. Hiding the dock (`Cmd/Ctrl+\`) folds it to that row, so every
output surface reopens from one place. Compare is a dock tab, not a per-tab flag:
`utils/compareDock.ts` opens and closes it for the shortcut and the palette.
Validation and view-only tabs show their report above the Console rows, a
desktop Go or Rust tab whose binary is missing shows
`Layout/MissingToolchainPanel.tsx` there.

Console auto-follow is active only while the viewport remains at the bottom.
`ConsolePanel` records its last pinned geometry so a manual upward scroll wins
even when an incoming row renders before the browser dispatches `scroll`;
returning to the bottom resumes follow without clearing existing output.

Account settings explain plan access separately from platform and installed
toolchains. The pricing link uses the existing `window.lingua.openExternal`
bridge so Electron's navigation guard stays intact, and signing-key metadata
stays behind a native disclosure rather than competing with activation.
Desktop JS runtime pickers and the command palette probe Node, Deno and Bun
only while their surfaces are open. A known-missing binary leads to the shared
install/retry notice instead of changing modes; an unverified or failed probe
does not masquerade as a confirmed missing installation. Web continues to show
the separate Desktop-only boundary without probing the host. Native picker
previews use only the shared toolchain-discovery env keys (including retry),
and do not emit the project-env-used event; explicit Run still receives the
user's configured env and owns that adoption signal.
Desktop language menus, the palette and an active Go or Rust tab probe the
toolchain through `stores/nativeToolchainStore.ts`. A confirmed missing
binary disables Run and the Dock Console shows the missing-toolchain panel
(Installation guide, Choose binary…, Detect again); a failed check leaves Run
enabled and the next run detects again. Creating an editor tab stays possible
without the compiler. These passive probes share the same env
filter and telemetry boundary as the JS runtime picker; unrelated project
secrets and code-loading flags never reach menu-opened binaries. Web never
probes the host toolchains.
Copy reference and Copy with context are Free actions on the main Monaco editor,
the modified side of the Git diff, and the command palette. They require an
explicit nonempty selection and read only that Monaco range. Metadata uses the
capability-relative path when safe, otherwise the sanitized tab basename;
absolute file paths and the unselected buffer are never added. The context
format preserves selected line endings and grows its Markdown fence beyond
any backticks in the selection. Clipboard access happens only on activation,
with an EN/ES failure notice when the write is denied.
Run Capsule Settings can save the same sanitized `RunCapsuleV1` JSON used by
clipboard export through the existing capability-backed desktop Save dialog or
web download. A separate disclosure presents copyable CLI validate and replay
commands; it never invokes the CLI. Import and validation remain inert, while
replay is explicitly marked as executing trusted source with OS permissions.
At effective widths below 760 CSS px, Settings moves the rail into a
horizontally scrollable tablist and stacks spec-row controls beneath their
labels; the selected panel remains the only mounted tabpanel. Keep tab focus,
search navigation, and activation usable at 200% zoom instead of letting a
fixed sidebar clip the panel.

### Magic-comment boundaries

Keep the always-mounted Git surfaces separate from the transformation engine:

- [`utils/gitMagicCommentPolicy.ts`](utils/gitMagicCommentPolicy.ts) owns the
  lightweight `@git-status-off` and `@git-watch-head-off` buffer predicates
  used by Git detection, status, and tab affordances.
- [`utils/magicComments/`](utils/magicComments/) owns source
  transformations and presentation directives. Its `index.ts` preserves the
  public import path; directive, lexer, and transform modules use direct sibling
  imports internally. The entire folder stays behind editor-provider and
  execution boundaries; Git consumers must not import it or its submodules.
- [`testing/RichConsoleE2eFixture.tsx`](testing/RichConsoleE2eFixture.tsx) is
  reached from the web entry through a conditional `import()` only. A static
  import would put the complete Console tree back into normal web startup.

### Progressive startup boundaries

- [`hooks/useOnboardingChoreography.ts`](hooks/useOnboardingChoreography.ts)
  is a persisted-state gate. Keep welcome source, execution/snippet observers,
  and toast actions in
  [`hooks/onboardingChoreographyRuntime.ts`](hooks/onboardingChoreographyRuntime.ts)
  so completed onboarding has no runtime startup cost.
- [`hooks/DependencyDetectionHost.tsx`](hooks/DependencyDetectionHost.tsx)
  activates classification after the first browser idle opportunity. The host
  stays independent of the classifier implementation and catches optional
  chunk failures outside React rendering so they cannot replace the shell.
- [`hooks/dependencyDetectionPaste.ts`](hooks/dependencyDetectionPaste.ts) is
  the only dependency-detection module Monaco imports directly. It carries the
  paste timestamp and debounce choice, not adapter or store implementation.

## Component surfaces

The renderer is intentionally split by feature instead of by component type.

| Feature folder                                                                                                    | Main files                                            | Notes                                                          |
| ----------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------- | -------------------------------------------------------------- |
| [`components/Layout/`](components/Layout)                 | `AppLayout.tsx`, `BottomPanel.tsx`, `dockTabs.ts`     | Owns shell composition, panel layout, sidebar/drawer behavior; the results dock stays behind a lazy boundary so its feature tree stays out of the initial bundle |
| [`components/Chrome/`](components/Chrome)                 | `CommandBar.tsx`, `CommandBarSlot.tsx`, `AppChrome.tsx` | The 48 px command bar (default) and the undocked title row     |
| [`components/a11y/`](components/a11y)                     | `LiveAnnouncer.tsx`                                   | Single polite `aria-live` region for screen-reader announcements |
| [`components/Editor/`](components/Editor)                 | `CodeEditor.tsx`, `EditorTabs.tsx`, `EditorTabContextMenuHost.tsx`, `PulseRailHost.tsx` | Owns Monaco, eager tab orchestration/rows, activation-scoped tab actions, inline result surface, the run rail (`utils/pulseRail.ts`), completion providers |
| [`components/ErrorBoundary.tsx`](components/ErrorBoundary.tsx) | `ErrorBoundary.tsx`                                   | Render-crash containment and fallback surfaces                 |
| [`components/FileTree/`](components/FileTree)             | `FileTreeHost.tsx`, `FileTree.tsx`, `FileTreeNode.tsx` | Owns the activation boundary, project explorer rendering, the header's ⋯ menu (`ui/OverflowMenu`), and inline tree interactions |
| [`components/ProjectTerminal/`](components/ProjectTerminal) | `ProjectTerminalPanel.tsx`, `TerminalSessionPane.tsx`, `TerminalTabStrip.tsx`, `TerminalSearchBar.tsx`, `terminalTheme.ts`, `terminalAddons.ts` | Desktop-only, lazily loaded multi-session (up to 4 tabs) xterm surface for owner-bound project PTYs with scrollback search and live theme/typography sync |
| [`components/Toolbar/`](components/Toolbar)               | `FloatingActionPill.tsx`, `executionControlPolicy.ts` | `FloatingActionPill` renders the run controls docked inside `CommandBar`, or floating after Undock, resolving product eligibility through one pure policy |
| [`components/Settings/`](components/Settings)             | `SettingsModal.tsx` plus section files                | Split by settings domain instead of one monolith               |
| [`components/CommandPalette/`](components/CommandPalette) | `CommandPalette.tsx`, `useCommandPaletteCommands.ts`, stable model facade plus domain registries | Thin combobox UI plus store-backed catalog orchestration and ordered pure model assembly |
| [`components/ContextualHints/`](components/ContextualHints) | `ContextualHint.tsx` | Platform-aware guidance and persisted opt-out for empty product surfaces |
| [`components/Console/`](components/Console)               | `ConsolePanel.tsx`                                    | Runtime logs, filters, output actions                          |
| [`components/GuidedTour/`](components/GuidedTour)         | `GuidedTourProvider.tsx`, step helpers                | First-run tour orchestration and target selectors              |
| [`components/Notebook/`](components/Notebook)             | `NotebookView.tsx`, `NotebookToolbar.tsx`, `NotebookCellList.tsx`, cell rows | Notebook orchestration, toolbar/export lifecycle, virtualized cells, keyboard command mode |
| [`components/DeveloperUtilities/`](components/DeveloperUtilities) | utility panel files                           | 31 utility panels plus panel-specific validation/output UX. GUI actions to code add Save as JS snippet to a pipeline (`../shared/utilityPipelineJs.ts`), and the launcher list (`UtilityLauncherList.tsx`) heads with the clipboard tools and their previews from `hooks/useClipboardSuggestion.ts` and `launcherPreviews.ts` and adds Send output to cards (`SendOutputCards.tsx`, ranked and previewed in `sendTargets.ts`) with step controls; Insert at cursor and Open as JSON tab under the cards hand the output back to the editor (`EditorHandoffRow.tsx`, `editorHandoff.tsx`; the insert reads the cursor `CodeEditor` records in `runtime/editorAccess.ts` and is queued in `runtime/editorInsert.ts`, which `CodeEditor` applies once it shows the tab). Desktop builds expose `PopoutUtilityButton.tsx` to detach any tool into `UtilityPopoutApp.tsx` via the lazy `?utility-popout=<id>` route |
| [`components/Dependencies/`](components/Dependencies)     | `DependenciesPanel.tsx`                               | JS/TS and Python dependency detection/install surfaces          |
| [`components/BrowserPreview/`](components/BrowserPreview) | `BrowserPreviewPanel.tsx`                             | Iframe preview panel and active iframe bridge integration       |

Browser preview treats the iframe's `done` signal as provisional: the runner
keeps the listener briefly for first-turn `unhandledrejection` delivery before
publishing a result. A failed run overlays a View console action that moves
focus to the Console tab; editing and running again removes the recovery UI.
The retained successful document is restored only for the same editor tab, so
a failed refresh cannot display another tab's preview.
| [`components/Debugger/`](components/Debugger)             | `DebuggerDrawer.tsx` (lazy, via `DebuggerDrawerHost.tsx`), `DebuggerStepHud.tsx` (lazy, via `DebuggerStepHudHost.tsx`), `useDebuggerControls.ts`, `DebuggerBreakpointList.tsx`, `DebuggerWatchList.tsx` | Shared JS/TS/Python/Go/Rust pause controls, the step HUD under the paused line and paused-frame display; advanced breakpoint modes stay JS/TS-only and native watches disclose side effects |
| [`components/AI/`](components/AI)                         | `ExplainErrorDialog.tsx`, `ExplainErrorPanel.tsx` (lazy, via `ExplainPanelHost.tsx`), `ExplainModeSwitch.tsx` (Local · Ollama / My endpoint), `ErrorLineRow.tsx` (lazy, the actions at the end of a failing line), `useExplainConversation.ts` | BYO-key "Explain this error": the consent dialog for SQL/HTTP/notebook, the panel anchored beside the editor for code tabs, the failing-line actions, and the shared conversation hook |
| [`components/HttpWorkspace/`](components/HttpWorkspace)   | `HttpWorkspacePanel.tsx`                              | HTTP request workspace, response preview, capsule creation      |
| [`components/ImportPreview/`](components/ImportPreview)   | `ImportPreviewOverlay.tsx`, `ImportPreviewBody.tsx`, `PlaygroundUrlImportForm.tsx`   | cURL, notebooks, Postman, Bruno file/folder, and bounded playground URL previews before opening workspace tabs; paste, file and drop are explicit (opening the overlay never reads the clipboard); directory reads live in `hooks/brunoDirectoryImport.ts` and URL policy lives in `shared/importers/playgroundUrlImport.ts` |
| [`components/KeyboardShortcuts/`](components/KeyboardShortcuts) | `KeyboardShortcutsModal.tsx`                   | Shortcut editor modal and preset import/export UI              |
| [`components/NativeExecutionWarning/`](components/NativeExecutionWarning) | `NativeExecutionWarning.tsx`             | Desktop-native runtime warning copy                            |
| [`components/NetworkAsk/`](components/NetworkAsk) | `NetworkAskDialog.tsx` | Asks whether running code may reach a host (Ask network policy) |
| [`components/LocalMcp/`](components/LocalMcp) | `LocalMcpRuntimeHost.tsx`, `LocalMcpApprovalDialog.tsx` | Desktop-only host and lazy per-call approval modal for opt-in Local MCP execution tools |
| [`components/SqlWorkspace/`](components/SqlWorkspace)     | `SqlWorkspacePanel.tsx`, `SqlExplorer.tsx`, `SqlResultPreview.tsx`, `SqlVirtualGrid.tsx`, `SqlExportDialog.tsx` | SQL workspace (Local DuckDB and database connections): connection bar and picker, new-connection sheet, Connections manager with imports, and production dialogs (`SqlConnection*.tsx`, with the SSH tunnel and Safety sections, the shared `sqlConnectionForm.tsx` and `SqlConnectionChip.tsx`, and `sqlConnectionManagerModel.ts`), Explorer with a connection's tree and object detail (`SqlRemoteTree.tsx`, `SqlObjectDetail.tsx`), results under the editor (virtualized grid, filters, value viewer, column rail), export and Local hand-offs, and the Instant SQL strip (`SqlInstantPreview.tsx`, fed by `instantSqlChannel.ts`, with `SqlInstantTable.tsx` and the `SqlExprBreakdown.tsx` tree) |
| [`components/CapsuleImport/`](components/CapsuleImport)   | `CapsuleImportOverlay.tsx`, `CapsuleImportPreview.tsx` | Run Capsule and Capsule Workspace validation, read-only preview, and inert per-file open routing |
| [`components/CapsuleList/`](components/CapsuleList)       | `CapsuleListOverlay.tsx`, `CapsuleWorkspaceExportDialog.tsx` | Capsule browsing, comparison, bounded multi-file export, and replay affordances |
| [`components/ProjectSearch/`](components/ProjectSearch)   | `ProjectSearch.tsx`                                   | Project-wide search, result selection, and reveal routing      |
| [`components/ProjectReplace/`](components/ProjectReplace) | `ProjectReplace.tsx`                                  | Project-wide replacement preview/apply flow                    |
| [`components/Timeline/`](components/Timeline)           | `TimelinePanel.tsx` (lazy Timeline dock tab), `TimelineLineHost.tsx` | Execution timeline: replay of the latest Record run from `stores/timelineStore.ts` and `utils/timelineModel.ts`, with the editor showing the selected step, its echoes and unreached lines |
| [`components/RunRegions/`](components/RunRegions)       | `RunRegionsHost.tsx`, `RunRegions.tsx` (lazy), `runtime/regionRun.ts` | Run regions: `%%` regions from `utils/runRegions.ts`, the region chips above the editor, Cmd/Ctrl+Shift+Enter (run all) in the editor and the latest region output from `stores/runRegionStore.ts` under its region, with an inline stdin row when the run stopped for input; the Run shortcut picks the region at the cursor through `runtime/regionRun.ts`, and masked stdin answers stay in memory in `runRegionStore` |
| Run state                                                 | `hooks/useRunStale.ts`, `RunMeter/RunMeter.tsx`, `Settings/RunPolicySection.tsx`, `Editor/stopRunKeybinding.ts` | Stale results against `resultStore.ranCode`, the per-group Scratchpad run policy, and Cmd/Ctrl+. Stop |
| [`components/RunCompare/`](components/RunCompare)       | `RunComparePanel.tsx` (lazy Compare dock tab), `runCompareModel.ts` | Compare runs: runs by day, a diff of code, stdout, inline values and exit, Restore as new tab and Pin as capsule |
| [`components/ProjectTests/`](components/ProjectTests)     | `TestsPanel.tsx` (lazy dock tab), `TestsMeter.tsx` and `TestsDockControls.tsx` (lazy dock column and tab-row controls), `TestLineAnswersHost.tsx` (mounted by `CodeEditor`, lazy-loads `TestLineAnswers.tsx` with `TestFailureCard.tsx`), `answerColumn.ts`, `codeUnderTestChange.ts`, `colorizedLines.ts`, `openTestFailure.ts` | Desktop project-suite discovery, runner selection, live output, stop, result UX, each test's result in the editor's answer column, and the failure card with the uncommitted change in the code under test |
| [`components/ProjectBundle/`](components/ProjectBundle)   | bundle import/export overlays                         | Project bundle import/export UX; the shared archive codec loads only after an explicit export/import action |
| [`components/GoToSymbol/`](components/GoToSymbol)         | `GoToSymbol.tsx`                                      | Current-document symbol filtering and same-tab reveal routing  |
| [`components/QuickOpen/`](components/QuickOpen)           | `QuickOpen.tsx`                                       | Open-tab, recent-file, and project-index file navigation       |
| [`components/Share/`](components/Share)                   | `ShareLinkButton.tsx`, `ShareLinkController.tsx`, lazy flow + confirmation modal | Startup-safe share affordance, activation, generation, and copied-link feedback |
| [`components/Snippets/`](components/Snippets)             | `SnippetsModal.tsx`                                   | Snippet browser and insert flow                                |
| [`components/StatusBar/`](components/StatusBar)           | `StatusBar.tsx`, `useStatusBarModel.ts`              | Persistent 24px bottom bar: language, lint, cursor, indent, Git |
| [`components/StatusNotice/`](components/StatusNotice)     | `StatusNoticeBanner.tsx`                              | Global status-notice banner rendering                          |
| [`components/Start/`](components/Start)                   | `StartPrompt.tsx`, `StartPickUp.tsx`, `StartNew.tsx`, `StartTemplates.tsx`, `startModel.ts` | Start sections that `Editor/EditorEmptyState.tsx` composes when no tab is open; copy lives in the lazy `start.json` catalog |
| [`components/Welcome/`](components/Welcome)               | `ProjectTemplatesPanel.tsx`, `ProjectTemplatesOverlay.tsx` | Project template launcher, opened from the palette and Start    |
| [`components/Recipes/`](components/Recipes)               | `RecipesOverlay.tsx`, `RecipeRunPanel.tsx`            | Recipe browser, tab binding, assertion runner panel            |
| [`components/Answer/`](components/Answer)                 | `AnswerObject.tsx`, `answerObjectModel.ts`, `answerLiteral.ts`, `answerDetectors.ts` | One answer as every surface draws it: type tag, value coloured by type and its picture (bars, spark, shared-scale bars, compact table, colour chips, gauge, relative time). Reads rich payloads or printed text (JSON, Python reprs, JS object literals); the colour, ISO date and threshold detectors live in `answerDetectors.ts` |
| [`components/ui/`](components/ui)                         | `chrome.tsx`, `keyboard.ts`, `Glyph.tsx`, `RunStateGlyph.tsx`, `answer.tsx`, `OverflowMenu.tsx`, `LanguageSquare.tsx` | Shared presentational primitives only; the glyph set, run states, motion tokens and answer typography load `identity.css` lazily; the one keycap is `Kbd` in `chrome.tsx`, the ⋯ menu is `OverflowMenu`, the language code square is `LanguageSquare` |

Keyboard shortcuts use two data layers with different activation costs:

- [`data/keyboardShortcuts.ts`](data/keyboardShortcuts.ts) is the
  startup-safe structural catalog. Keep ids, groups, default combos, matching,
  overrides, and display formatting here because global dispatch and compact
  key hints need them before any overlay opens.
- [`data/keyboardShortcutReference.ts`](data/keyboardShortcutReference.ts)
  owns localized label/description keys, group labels, and search keywords.
  Import it only from the lazy Settings and Keyboard Shortcuts surfaces so
  reference presentation does not join every workspace startup.
- `ShortcutId` is derived from the structural catalog and the metadata record
  must satisfy that union, making missing or stale reference rows a compile
  error.

The command palette buckets ranked results with
[`components/CommandPalette/commandPaletteGroups.ts`](components/CommandPalette/commandPaletteGroups.ts):
group order, the command-to-shortcut map for the keycap column, and the Tab
group jump. Keep shortcuts out of command descriptions; add the command id to
that map instead, so the keycap follows the user's overrides. A combo outside
the remappable catalog (paste as plain text) sets `CommandEntry.shortcut`.
While filtering, groups follow their best-ranked match so Enter runs the top hit.
On the empty query the Recent group holds the newest open tabs and recent files
with their `lastAnswer` (`commandPaletteRecentFiles.ts`); executed commands go
to `commandHistoryStore` and show only in the Cmd+; stack.
`usePaletteAutodetect.ts` reads the query with
`shared/paletteIntent.ts` and puts one Autodetected row above the groups (a
question for Explain this code, or a file for Quick Open); that row is not a
registry command, so it never enters the recent stack or the ranking.

Upgrade surfaces go through the `plans.compare`
command: `components/Plans/ComparePlansDialog.tsx` (lazy overlay
`compare-plans`) renders `shared/plans.ts`, whose Free numbers come from
`FREE_TIER_LIMITS` and the timeline caps, and `components/ui/ProChip.tsx` is
the PRO mark limited features use to open it.
The Free slice sizes live in `FREE_TIER_LIMITS` (`src/shared/entitlements.ts`).

The Utilities workspace tab folds its tool list to `UtilityRail` (56 px) and
persists the choice in `utilityWorkspaceStore.toolListOpen`; `Cmd/Ctrl+B` goes
through `utils/explorerToggle.ts`, which targets that list on a Utilities tab
and the project explorer elsewhere. The modal keeps the full card list.
The main panel group keeps its editor subtree mounted across layout changes, preserving visited Utilities panels and their local drafts until the Utilities tab closes or the app reloads; each orientation restores its own saved panel sizes.

Quick Open (`Cmd/Ctrl+P`) lists files. A workspace on screen can put its own
rows first through `utils/quickOpenScope.ts`: the SQL panel registers database
objects and saved queries, already translated and carrying their Enter,
`Cmd/Ctrl+Enter` and `Alt+Enter` actions, so Quick Open imports no SQL code.

Developer Utilities use separate startup and implementation layers:

- [`data/developerUtilityCatalog.ts`](data/developerUtilityCatalog.ts) is the
  always-reachable identity and authorization catalog. Keep it limited to ids,
  title keys, and entitlement metadata.
- [`stores/utilityWorkspaceStore.ts`](stores/utilityWorkspaceStore.ts) keeps
  synchronous workspace selection and the session-only Smart Paste hand-off in
  the startup graph. It migrates the last selected tool from the legacy history
  envelope into its own versioned key, but never persists pasted input.
- [`stores/utilityHistoryStore.ts`](stores/utilityHistoryStore.ts) owns
  history limits, favorites, entitlement-gated persistence, and quota trimming.
  It loads with the Utilities or Settings surface rather than with the editor
  store; do not import it from global workspace actions.
- [`data/developerUtilities.ts`](data/developerUtilities.ts) adds action labels,
  descriptions, keywords, and aliases for the lazy Command Palette and
  Utilities workspace. It must stay out of the initial static graph.
- [`utils/developerUtilityDetection.ts`](utils/developerUtilityDetection.ts)
  owns cheap synchronous predicates shared by Smart Paste and panel Apply
  eligibility.
- [`data/developerUtilityDetectors.ts`](data/developerUtilityDetectors.ts)
  exhaustively maps every utility id to a predicate or an explicit `null`.
  It is imported from the lazy panel primitives, not from the catalog.
- [`utils/developerUtilities.ts`](utils/developerUtilities.ts) owns the full
  analyzers and transformations. It loads with utility panels that use those
  implementations rather than with the workspace shell.

Renderer-local language intelligence also stays activation-scoped:

- [`languageSupport/registry.ts`](languageSupport/registry.ts) contains
  startup-safe descriptors for every language. Descriptors may advertise a
  `loadLanguageIntelligenceAdapter` function, but must not import an analyzer
  implementation at module scope.
- [`languageIntelligence/index.ts`](languageIntelligence/index.ts) caches one
  asynchronous adapter load per language and drops failed loads so a later
  activation can retry.
- [`hooks/useLanguageIntelligenceDiagnostics.ts`](hooks/useLanguageIntelligenceDiagnostics.ts)
  waits for the active-language debounce before requesting an adapter. Python
  and Ruby analysis therefore arrives with a matching editor tab instead of
  with the JavaScript-first workspace shell.
- [`languageIntelligence/goAdapterSingleton.ts`](languageIntelligence/goAdapterSingleton.ts)
  and
  [`languageIntelligence/rustAdapterSingleton.ts`](languageIntelligence/rustAdapterSingleton.ts)
  keep desktop bridge detection synchronous but import their JSON-RPC adapter
  implementations only after gopls or rust-analyzer reports ready. Concurrent
  diagnostics and document-sync requests share one load, failed loads remain
  retryable, and the synchronous getter is populated for Monaco provider hot
  paths after activation.

Inline execution feedback separates diagnostic correctness from result
presentation:

- Scratchpad defaults to live top-level expression capture for JavaScript,
  TypeScript, and Python. JS/TS instrument source before worker execution;
  Python delegates module-level selection to CPython's `ast` parser inside
  Pyodide so indentation, multiline syntax, docstrings, and function bodies are
  not guessed by a TypeScript-side line scanner.
- [`hooks/useExecutionMarkers.ts`](hooks/useExecutionMarkers.ts) keeps Monaco
  error and warning markers eager because a compile failure can arrive without
  a displayable line result.
- [`components/Editor/InlineResultWidgetsHost.tsx`](components/Editor/InlineResultWidgetsHost.tsx)
  is the startup-safe boundary. It loads the overlay runtime only after a run
  produces a visible value or statement timing.
- [`components/Editor/InlineResultWidgets.tsx`](components/Editor/InlineResultWidgets.tsx)
  owns the overlay shells and their placement in the answer column: a dotted
  leader from the line's text, a row under the line when its text reaches
  the column, and a row after the last free line for what a tall answer cannot
  spread over. A tall answer that cannot stand beside its whole multi-line
  statement moves under the statement's last line, and narrow editors put every
  answer under its line at the code's indent. It also portals the column header
  (`AnswerColumnHeader.tsx`) into a slot above the editor. Each line's answers
  portal in through `InlineAnswerLine.tsx`.
  Failed chunk delivery reports localized reload guidance instead of silently
  dropping execution output.
- [`components/Editor/answerLayout.ts`](components/Editor/answerLayout.ts) is
  the one place an editor's answer column reserves space; owners still measure
  and draw their own widgets. The step HUD, code answers, test answers
  (`ProjectTests/answerColumn.ts`), the failure card and the run region card
  (`RunRegions/RunRegions.tsx`) publish the rows they
  need under a line, and the layout keeps one view zone per line, stacked in
  that order, tells each owner where its row starts, follows the rows through
  edits and touches only the lines whose stack changed. Each zone continues the
  run rail of the line above in its margin, read from that line's rail
  decoration: lit under an answered or reached line, dotted otherwise (only into
  a line the rail goes on through), never the mark. Owners also publish the space
  they take after a line's text, which follows that text through edits (the
  failing-line actions, then code answers, then test answers), so a test answer
  on a line a code answer takes moves under it, after the code's row, and a tall
  code answer never spreads over a test answer's line or the step bar. It loads with the answer
  chunks, never at startup.
- Structured runtime and transpile failures also project one bounded red inline
  row onto their source line (or the last non-empty line when no trustworthy
  location exists); the console keeps the full stack/detail surface.
- [`hooks/autoRunStickyResults.ts`](hooks/autoRunStickyResults.ts) preserves a
  sticky watch or auto-log value after failure only when its exact source line
  is unchanged and the error belongs elsewhere. Editing, removing, or disabling
  that expression invalidates the old inline value.

Project bundle commands keep their always-available entry points separate from
their filesystem/archive choreography:

- [`hooks/useProjectBundle.ts`](hooks/useProjectBundle.ts) exposes stable
  startup-safe callbacks to App, shortcuts, the File Tree, and lazy overlays.
- [`hooks/projectBundleRuntimeLoader.ts`](hooks/projectBundleRuntimeLoader.ts)
  caches the activation load and evicts rejected chunk requests so a later
  explicit action can retry.
- [`hooks/projectBundleRuntime.ts`](hooks/projectBundleRuntime.ts) owns project
  traversal, archive export/import, tab restoration, status feedback, and
  telemetry. It loads only after the user requests an export or confirms an
  import. Web and desktop both preserve raw file bytes; shared limits abort the
  entire export rather than silently omitting unreadable or oversized files.
- [`../shared/projectBundleLimits.ts`](../shared/projectBundleLimits.ts) owns
  the cross-runtime count, entry, compressed, and inflated-byte budgets.
  [`../shared/projectBundle.ts`](../shared/projectBundle.ts) owns archive path
  validation, packing, and streaming decode with actual-byte accounting.

Manual execution keeps persistent run controls separate from activation-only
orchestration:

- [`hooks/useRunner.ts`](hooks/useRunner.ts) subscribes to shared run status,
  exposes stable Run/Stop callbacks, and keeps Stop available while execution
  implementation chunks are preparing.
- The run controls' primary button switches its visible name,
  accessible name, and icon to Stop during a run; runtime download progress
  remains secondary text instead of hiding that action.
- [`components/Toolbar/executionControlPolicy.ts`](components/Toolbar/executionControlPolicy.ts)
  keeps platform and license gates independent. Web users see both requirements
  for a paid desktop language rather than an upgrade message that implies web
  execution becomes available after purchase; selectors keep the same cues.
- [`utils/runtimeModeSupport.ts`](utils/runtimeModeSupport.ts) applies the
  shell boundary to JS/TS runtime writes. A restored desktop-mode tab stays
  intact on web but cannot Run there; new web tabs fall back to Worker, while
  menus, Settings, the palette, and the runtime-cycle shortcut explain or
  skip desktop subprocesses without changing the stored session.
- [`hooks/manualRunControllerLoader.ts`](hooks/manualRunControllerLoader.ts)
  owns the retryable activation load. A rejected request is evicted so the next
  explicit Run action can recover.
- [`runtime/manualRunController.ts`](runtime/manualRunController.ts) owns
  entitlement checks, native trust gating, runner lifecycle, tab status,
  accessibility announcements, and telemetry. It loads only after a user asks
  Lingua to run or debug a tab.
- [`runtime/executeTabManually.ts`](runtime/executeTabManually.ts) is the
  short orchestrator every manual run shares. Its steps live in
  [`runtime/execute/`](runtime/execute): `resolveRunPlan` decides the mode,
  debug path, timeout precedence and execution context without touching
  state; `prepareRun` shows the runtime bootstrap and gets the runner (or a
  native debugger session); `runAndCollect` runs it, streaming console output
  and arming the countdown deadline; `publishRunResult` shows the outcome;
  `recordRunHistory` builds the run capsule and the history record.

The opt-in Run Ledger has a similar persistence boundary:

- [`hooks/useRunLedgerTap.ts`](hooks/useRunLedgerTap.ts) keeps only the
  execution-history subscription and the persisted opt-in check at startup.
- [`runtime/runLedger.ts`](runtime/runLedger.ts) and
  [`runtime/duckdbClient.ts`](runtime/duckdbClient.ts) load on the first new
  manual run after the user enables the ledger. Opening their explicit
  Settings or SQL surfaces may also load them.
- Runs observed while the setting is off are marked seen but never imported or
  recorded retroactively. Chunk-load failures remain best-effort and retry on
  the next enabled run.

The guided tour keeps its startup contract separate from its visual engine:

- [`components/GuidedTour/GuidedTourProvider.tsx`](components/GuidedTour/GuidedTourProvider.tsx)
  keeps the stable context, completion flag, and activation request in the
  workspace graph.
- [`components/GuidedTour/GuidedTourRuntime.tsx`](components/GuidedTour/GuidedTourRuntime.tsx)
  owns step positioning, focus management, selector polling, and tour UI. It
  loads only when first-run auto-start or an explicit launcher requests a tour.
- Runtime load failures clear the loader cache for retry and push a localized
  status notice instead of leaving the request without feedback.

The Electron-only desktop smoke harness is activation-scoped as well:

- [`hooks/useDesktopSmoke.ts`](hooks/useDesktopSmoke.ts) keeps only the
  bridge-enabled effect in the workspace startup graph.
- [`hooks/desktopSmokeRunner.ts`](hooks/desktopSmokeRunner.ts) owns the smoke
  cases, artifact generation, memory snapshots, and execution loop. It loads
  only after Electron injects the desktop-smoke bridge. Before capturing
  evidence the dev-server harness passes a throwaway signed Pro license through
  the smoke-only CLI channel (LaunchServices may drop environment variables)
  and activates it through the real main-process verifier, so paid Go/Rust cases
  are not silently blocked by Free-tier guards. It then normalizes the disposable
  profile to the privacy-preserving declined telemetry state, marks onboarding
  stages complete, clears transient notices, and restores the viewport origin
  so screenshots expose the runtime output rather than first-run chrome.
- A runner chunk or startup failure reports `finish(false)` to the smoke
  controller instead of leaving CI waiting for its outer timeout.
- The outer launcher validates both the summary error field and the final
  progress status instead of trusting the macOS LaunchServices exit code; a
  partial matrix cannot be reported as green just because its captured cases
  passed before the renderer failed.

Telemetry also has an explicit loading boundary:

- [`utils/telemetry.ts`](utils/telemetry.ts) is the stable call-site facade.
  Keep direct `trackEvent` consumers on this path so configured consent is
  checked before any delivery implementation loads.
- [`utils/telemetryPolicy.ts`](utils/telemetryPolicy.ts) owns the lightweight
  endpoint, kill-switch, and persisted-consent preflight. Invalid endpoints
  still warn once without loading the emitter.
- [`utils/telemetryEmitter.ts`](utils/telemetryEmitter.ts) owns base fields,
  redaction, trust-ledger capture, and best-effort network delivery. It must
  remain dynamically reachable only after the policy allows an event.
- [`../shared/bootTelemetry.ts`](../shared/bootTelemetry.ts) contains the small
  boot phase and duration-bucket vocabulary needed before first paint. The
  stable [`../shared/telemetry.ts`](../shared/telemetry.ts) facade keeps the
  complete catalog, closed value registries, redactor, and wire helpers behind
  the emitter boundary. Its responsibility modules live under
  [`../shared/telemetry/`](../shared/telemetry/) and are not application import
  targets.

Sharing separates its always-available triggers from both implementations:

- [`components/Share/ShareLinkButton.tsx`](components/Share/ShareLinkButton.tsx)
  and
  [`components/Share/ShareLinkController.tsx`](components/Share/ShareLinkController.tsx)
  keep the visible affordance, command listener, and localized loading/error
  shell in the startup graph.
- [`components/Share/ShareLinkFlow.tsx`](components/Share/ShareLinkFlow.tsx)
  owns outgoing encoding, confirmation, clipboard writes, and terminal
  telemetry. It loads only after a button, palette, or shortcut request.
- [`hooks/useShareLinkBoot.ts`](hooks/useShareLinkBoot.ts) inspects only the
  small protocol prefix. A matching URL fragment loads
  [`hooks/shareLinkImport.ts`](hooks/shareLinkImport.ts), while ordinary and
  foreign hashes never download the codec or tab importer.
- Smart Paste recognizes the small protocol prefix with the editor, but
  [`clipboard/applyPasteIntent.ts`](clipboard/applyPasteIntent.ts) loads the
  codec only after the user accepts an actual share-link import.
- Both loaders cache successful chunks and evict rejected loads, so a
  transient failure closes with localized feedback and the next explicit
  action or reload can retry.

Result comparison has its own activation boundary:

- [`hooks/useLayoutAvailability.ts`](hooks/useLayoutAvailability.ts) keeps the
  stable-snapshot gate that decides when the dock offers Compare. On a tier that
  keeps run history, with code capture on ([`hooks/useRunCompareActive.ts`](hooks/useRunCompareActive.ts)), any
  recorded run opens the tab, which then loads the lazy
  [`components/RunCompare/RunComparePanel.tsx`](components/RunCompare/RunComparePanel.tsx).
- [`components/Editor/CompareResultsPanelHost.tsx`](components/Editor/CompareResultsPanelHost.tsx)
  provides localized loading and reload states without importing the diff
  implementation.
- [`components/Editor/CompareResultsPanel.tsx`](components/Editor/CompareResultsPanel.tsx),
  [`hooks/useComputedDiff.ts`](hooks/useComputedDiff.ts), and the worker client
  load together only after the user enables Compare.
- A successful chunk is reused for later comparisons. A rejected module load
  offers an explicit page reload because browsers retain failed module URLs in
  the current document's module map.

The project explorer follows the same document-safe boundary:

- [`components/Layout/AppLayout.tsx`](components/Layout/AppLayout.tsx) keeps
  sidebar and compact-drawer layout, focus, and dismissal behavior eager.
- [`components/FileTree/FileTreeHost.tsx`](components/FileTree/FileTreeHost.tsx)
  mounts only while either sidebar is visible and owns localized loading and
  reload states.
- [`components/FileTree/FileTree.tsx`](components/FileTree/FileTree.tsx), its
  recursive rows, context actions, open-tabs footer, and list windower load
  together on the first sidebar activation and are reused for later opens.
- A rejected module load remains cached for the current document and offers an
  explicit page reload rather than a retry that browsers cannot honor reliably.

The floating Variables inspector also stays behind its actual visibility gate:

- [`components/Editor/FloatingVariablesCardHost.tsx`](components/Editor/FloatingVariablesCardHost.tsx)
  watches primitive active-tab eligibility, the selected surface, and matching
  scope snapshot without re-rendering on editor keystrokes.
- [`components/Editor/FloatingVariablesCard.tsx`](components/Editor/FloatingVariablesCard.tsx)
  owns the portal, drag lifecycle, value rows, collapse state, and close action.
  It loads only after Variables is enabled on a supported non-Node tab.
- The loader retains a failed module request for the document and the host
  offers localized loading and reload states instead of an unreliable inline
  retry.

Recent Runs keeps its discoverable shell separate from its paid implementation:

- [`components/RunMeter/RunMeter.tsx`](components/RunMeter/RunMeter.tsx)
  owns the bars that open a run, Free's slice, global opener registration, and
  dismissal behavior. It portals the popover to the body, fixed above the meter,
  so the dock does not clip it.
- [`components/Editor/RecentRunsPopoverHost.tsx`](components/Editor/RecentRunsPopoverHost.tsx)
  and
  [`components/Editor/recentRunsPopoverLoader.ts`](components/Editor/recentRunsPopoverLoader.ts)
  provide localized loading/reload states and one cached module request per
  document.
- [`components/Editor/RecentRunsPopover.tsx`](components/Editor/RecentRunsPopover.tsx)
  owns the rows, relative-time interval, pin/replay controls, runner
  integration, and related icons. It loads only after a user with access opens
  Recent Runs: Pro, or Free's slice, which hides pin and replay.
- A failed module URL remains cached for the current document because browsers
  do not reliably recover it through an inline retry; the host offers an
  explicit Lingua reload instead.

Editor tabs keep their primary interaction path separate from contextual
actions:

- [`components/Editor/EditorTabs.tsx`](components/Editor/EditorTabs.tsx) and
  [`components/Editor/EditorTabItems.tsx`](components/Editor/EditorTabItems.tsx)
  keep tab rendering, activation, close, rename, overflow, and the
  right-click/Shift+F10 detector eager.
- [`components/Editor/EditorTabContextMenuHost.tsx`](components/Editor/EditorTabContextMenuHost.tsx)
  loads the implementation after activation; a failed request closes and uses
  the shared status-notice surface for localized reload guidance.
- [`components/Editor/EditorTabContextMenu.tsx`](components/Editor/EditorTabContextMenu.tsx)
  owns the portal actions, action keyboard navigation, and focus restoration.
  Its document-cached loader fetches it only after an actual context-menu
  request.
- The implementation bounds its fixed portal anchor to the viewport so edge
  activations do not clip contextual actions.

Run Capsule export keeps capture and discoverability separate from delivery:

- [`components/Editor/RunCapsuleExportButtonHost.tsx`](components/Editor/RunCapsuleExportButtonHost.tsx)
  observes only whether the in-memory execution history has a capsule; a fresh
  workspace renders no unavailable control and requests no export code.
- [`components/Editor/runCapsuleExportLoader.ts`](components/Editor/runCapsuleExportLoader.ts)
  owns document-cached module requests for the result-header control and the
  shared clipboard pipeline.
- [`components/Editor/RunCapsuleExportButton.tsx`](components/Editor/RunCapsuleExportButton.tsx)
  receives the already-selected capsule and owns copied feedback plus the
  rich-output marker. The Mod+Shift+X shortcut loads the same export pipeline
  only after confirming a capsule exists.
- Failed control or pipeline chunks log diagnostic context and surface
  localized reload guidance through the global status-notice surface.

The main-editor AI explanation flow keeps its request slot separate from its
paid implementation:

- [`components/AI/AiExplainCodeHost.tsx`](components/AI/AiExplainCodeHost.tsx)
  stays mounted as the single subscriber shared by the editor and Command
  Palette, but contains only the activation and localized loading/error shell.
- [`components/AI/ExplainCodeDialog.tsx`](components/AI/ExplainCodeDialog.tsx),
  its consent payload builder, answer renderer, and `runtime/aiClient.ts`
  transport load only after an explicit explain-code request.
- A failed dialog chunk closes the failed request, clears the loader cache, and
  lets the next explicit action retry without replacing the app shell.
- [`components/AI/AiEditSelectionHost.tsx`](components/AI/AiEditSelectionHost.tsx)
  does the same for Edit with AI: `EditWithAiDialog.tsx`, its static Monaco
  `DiffEditor` and `runtime/aiEditPreview.ts`, with the preview runners, load
  only after an explicit edit request.

Dependency detection keeps its always-mounted observer separate from parser and
platform work:

- [`hooks/useDependencyDetection.ts`](hooks/useDependencyDetection.ts) owns the
  active-tab subscription, debounce, detection hash, cache updates, telemetry,
  cancellation, and cheap no-import / oversized-buffer paths.
- [`hooks/dependencyDetectionRuntimeLoader.ts`](hooks/dependencyDetectionRuntimeLoader.ts)
  requests one shared runtime only after the source preflight finds a package
  candidate. Rejected chunk requests are evicted so the next edit can retry.
- [`hooks/dependencyDetectionRuntime.ts`](hooks/dependencyDetectionRuntime.ts)
  owns adapter loading and web/desktop classification. Cancellation crosses the
  lazy boundary so a disabled or replaced tab cannot run a parser that finishes
  loading late.
- A runtime or adapter load failure leaves the prior cache untouched and uses
  the global status notice for localized edit-to-retry guidance.

HTTP and SQL workspace entry points keep tab navigation separate from persisted
collection state:

- [`../shared/httpSensitiveHeaders.ts`](../shared/httpSensitiveHeaders.ts) is
  the startup-safe privacy-policy leaf used by Settings and import previews.
- [`../shared/httpWorkspaceSchema.ts`](../shared/httpWorkspaceSchema.ts) is the
  dependency-safe request/response contract used by import detection and
  preview. Keep only closed enums, limits, data shapes, UTF-8 sizing, and the
  blank-request factory there.
- [`../shared/httpSnapshot.ts`](../shared/httpSnapshot.ts) scrubs and diffs a
  response against the request's snapshot and suggests tests from a response.
- [`../shared/httpChain.ts`](../shared/httpChain.ts) derives chain tags, their
  order and chain-layer rows from capture rules; requests store only `chainRules`.
- [`../shared/httpPipeline.ts`](../shared/httpPipeline.ts) owns the dependency-
  free, 20-step bounded schema for named sequential HTTP pipelines. Pipelines
  reference saved request ids instead of copying requests, and the store prunes
  a step when its request is deleted.
- [`../shared/httpWorkspacePersistence.ts`](../shared/httpWorkspacePersistence.ts)
  owns strict request/response parsing at localStorage and IPC trust
  boundaries. Persistence consumers import this leaf directly so rehydration
  does not activate workspace behavior.
- [`../shared/httpWorkspaceQuery.ts`](../shared/httpWorkspaceQuery.ts) owns
  tolerant URL parsing and two-way synchronization with the Params editor.
  Keep it schema-only because it runs on every URL and parameter edit.
- [`../shared/httpWorkspaceHeaders.ts`](../shared/httpWorkspaceHeaders.ts)
  owns sensitive-name matching, Auth-tab injection, and final request-header
  composition. Browser and desktop transports, capsule export, code generation,
  and auth previews import it directly so they share one wire shape without
  activating serialization behavior.
- [`runtime/httpClient.ts`](runtime/httpClient.ts) is the platform transport
  dispatcher. Web runs browser `fetch` / `WebSocket`; desktop delegates through
  the optional preload bridge to the lifecycle-owned main-process HTTP handlers.
  SSE/WebSocket progress is bounded and scrubbed before the panel renders it.
- [`../node/httpProxy.ts`](../node/httpProxy.ts) and
  [`../main/httpWebSocket.ts`](../main/httpWebSocket.ts) own desktop networking
  (with `httpProxy.ts` shared by `lingua-cli`):
  scheme checks, every-hop SSRF validation, DNS-pinned sockets, redirect and
  credential policy, timeout/cancel, and byte/message ceilings. Both validate
  destinations through the shared
  [`../node/networkTargetPolicy.ts`](../node/networkTargetPolicy.ts) leaf. Renderer code
  must not add a desktop-only direct network path around this bridge.
- [`../shared/httpWorkspaceCurl.ts`](../shared/httpWorkspaceCurl.ts) owns
  shell-safe cURL serialization and request-body fidelity. Copy surfaces import
  it directly and mask the secrets of every variable scope it resolves against
  (`scopedEnvironmentFor`) before calling it.
- [`../shared/httpWorkspaceCaptures.ts`](../shared/httpWorkspaceCaptures.ts)
  owns response selectors and environment-write candidates for request
  chaining.
  [`../shared/httpWorkspaceAssertions.ts`](../shared/httpWorkspaceAssertions.ts)
  builds assertion evaluation on that selector leaf. Response and editor surfaces
  import these modules directly so neither domain depends on the complete
  behavioral facade.
- [`components/HttpWorkspace/httpJsonTreeModel.ts`](components/HttpWorkspace/httpJsonTreeModel.ts)
  owns the response tree's node pointers, search and the capture paths it
  offers; a path is offered only when the capture walker reads it back to the
  same value. `HttpRequestEditor` registers the handler that turns a picked
  value into a capture rule, so the rule lands in the editor's draft, not
  behind it. `httpUrlState` in `../shared/httpEnvironment.ts` decides when Send
  is on and returns only a verdict, never the resolved URL.
- [`../shared/httpWorkspace.ts`](../shared/httpWorkspace.ts) preserves the
  historical public API as a compatibility-only facade. Production code must
  import schema, persistence, headers, query, cURL, capture, and assertion
  leaves directly so the facade never becomes an activation boundary again.
  Import Preview loads its store-writing confirmation module only after the
  user accepts a valid preview, so merely inspecting input does not hydrate the
  HTTP collection or fetch the implementation chunk.
  Playground URL preview follows the same boundary: TypeScript source decodes
  locally, while Go source can reach only the fixed official raw endpoint with
  cancellation, redirect denial, content-type checks, and streamed byte caps.
- [`runtime/openWorkspaceTab.ts`](runtime/openWorkspaceTab.ts) only opens or
  focuses the stable editor tab, so keyboard shortcuts and Command Palette
  discovery do not hydrate either workspace collection during startup.
- Confirmed import surfaces create requests through
  [`stores/workspaceToolStore.ts`](stores/workspaceToolStore.ts). Its create
  mutations select the new request atomically before the lightweight bridge
  reveals the HTTP tab.
- Smart Paste keeps cURL detection with Monaco but loads the HTTP collection
  store only after the user accepts the import action. A deferred-load failure
  keeps the pasted text and surfaces localized retry guidance.
- The HTTP and SQL stores hydrate when their lazy workspace/import surface
  activates; neither store belongs in the initial renderer graph. Cmd/Ctrl+B
  on the SQL tab reaches the SQL store through a dynamic import for that reason.
- The SQL tab puts the connection bar (Local · DuckDB, or the query's saved connection) on top, the Explorer
  beside the editor and the results under it. On Local the Explorer reads its tree
  through [`runtime/sqlExplorerCatalog.ts`](runtime/sqlExplorerCatalog.ts)
  (tables, views, columns, row counts, macros, and the connection a copied
  table came from, read from its comment); `lingua_ledger` stays out of
  the tree but in editor completion. A table opened from the Explorer shows its
  rows under a generated SQL strip without adding a run to history.
  [`hooks/useSqlResultHandoffs.ts`](hooks/useSqlResultHandoffs.ts) owns the
  Export dialog's Save as table (Copy to Local on a connection's result), Send to
  Python tab and Save as run capsule;
  [`hooks/useSqlTablePreview.ts`](hooks/useSqlTablePreview.ts) owns Explorer
  table previews (on a connection too), with Edit table rows on the table's
  edit target or why it is read-only, and on Local foreign-key follow and
  back and Referenced by counts.
  [`hooks/useSqlConnectionObjects.tsx`](hooks/useSqlConnectionObjects.tsx)
  owns the picker, the connection sheet and the Connections manager (the
  sheet opens over it and returns to it), a connection's catalog tree
  (`SqlRemoteTree.tsx`) and object detail in the results area
  (`SqlObjectDetail.tsx`), completion tables, and the tab's Quick Open rows
  (Local tables and saved queries always, connection objects when read).

## State ownership

### User-invoked overlays

`App.tsx` owns one `AppOverlay` value for Settings, palettes, search,
Snippets, Recipes, importers, and every other user-invoked modal surface.
Opening one replaces the previous value; feature stores must not add parallel
`overlayOpen` flags. Domain state can outlive the overlay — for example, recipe
bindings remain in `recipeStore` after the Recipes browser closes — but
visibility stays in the single App slot.

The guided tour is a separate, short-lived onboarding layer. It closes any
existing App overlay synchronously when a start is requested and yields when
a shortcut opens one, including during the lazy runtime load or editor-readiness
wait. An interrupted start never resumes when that overlay closes; an explicit
retry reuses the loaded runtime. Only the current request can activate or report
a load failure. Dismissal restores the launcher only when no newer overlay owns
focus. Its task flow stays on the editor, Run action, and console; it must not open a
second modal from inside a tour step.

### Network policy for running code

Settings › Privacy chooses Allow, Ask or Block for code in the
JS/TS worker, Pyodide and ruby.wasm. Each run carries a `NetworkRunPolicy` built
by `networkAskStore.networkRunPolicyFor`; inside the worker,
`workers/networkGuard.ts` wraps fetch, XMLHttpRequest, WebSocket, EventSource
and nested workers; a run's policy holds until the next run, so work the code
leaves scheduled is checked too. Under Ask, an unknown host on
`fetch` posts `network-request`; the runner pauses its kill timer
(`runners/networkPolicyBridge.ts`) while `NetworkAskDialog` waits for an answer,
which then holds for that host in the tab. Synchronous APIs and Ruby cannot
wait, so they only reach hosts the tab already allowed. Pyodide installs the
guard at worker start, because `pyodide.http` captures `fetch` on import. Under
Ask and Block it also refuses `file:` outside the renderer root. It is a
best-effort guard, not a sandbox, and native runtimes are not covered.

### Settings discovery

Settings search uses the curated catalog in
`components/Settings/settingsSearchModel.ts`, not the mounted DOM. Only one
Settings tab is mounted at a time, so DOM search would silently miss controls
in every other tab. Catalog entries map localized labels, descriptions, and
cross-language aliases to a tab plus a stable focus target. Selecting a result
switches tabs, scrolls to the target, and moves keyboard focus there.

`SettingsSectionChips.tsx` reads the open tab's `SettingsSection`s from the
panel (`data-settings-chip`, the eyebrow or a short `chip` label) and shows a
chip per section once a tab has two or more; the pressed chip follows the
scroll. Give a new section a short `chip` when its eyebrow is long. Pro-only
rows pass `pro` to `SpecRow` and use `UnlockProLink` as their Free control.
The Editor tab's per-language defaults are one grid
(`PerLanguageDefaultsSection.tsx`) over the existing workflow, auto-log and
timeout maps; rows follow `RUNTIME_TIMEOUT_SUPPORTED_LANGUAGES`. Privacy's
Local data summary (`LocalDataSummary.tsx`) totals the audited stores, the
OPFS SQL database and the in-memory capsules, and its Clear everything runs the
same per-store clears, `clearPersistedSqlDatabase` and `clearCapsule`.

`LocalMcpSection.tsx` owns only transient consent, reveal, copy, and busy UI.
The desktop bridge and main process own endpoint credentials and lifecycle;
neither the token nor the running state is persisted in a renderer store.

Use the closest store that already owns the product concept instead of adding cross-cutting state to `App.tsx`.

| Store                                                                                               | Owns                                                              |
| --------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------- |
| [editorStore.ts](stores/editorStore.ts)     | tabs, active editor session, file/language metadata, pending reveal requests — thin assembly point that composes the focused editor\* modules below |
| [saveConflictStore.ts](stores/saveConflictStore.ts) | FIFO queue of atomic code-tab save conflicts (`FileSaveConflictDialog`) and minted Save As root cleanup |
| editor split — pure helpers: [editorStoreContext.ts](stores/editorStoreContext.ts) (shared `EditorSet`/`EditorGet` types), [editorModeHelpers.ts](stores/editorModeHelpers.ts) (runtime/workflow mode resolution), [editorTabUtils.ts](stores/editorTabUtils.ts) (tab helpers, capability droppers, workspace consts, `createDefaultTab`), [editorPersistence.ts](stores/editorPersistence.ts) (format-on-save + `persistTab`), [editorSelectors.ts](stores/editorSelectors.ts) (`getActiveTab`/`getActiveTabIndex`) | leaf helpers the assembly + consumers import; no store-cycle |
| editor split — action factories: [editorTabActions.ts](stores/editorTabActions.ts) (create/restore/remove/focus/duplicate), [editorWorkspaceActions.ts](stores/editorWorkspaceActions.ts) (notebook + SQL/HTTP openers), [editorContentActions.ts](stores/editorContentActions.ts) (buffer/exec-state/timeout/recipe-clear), [editorModeActions.ts](stores/editorModeActions.ts) (runtime/workflow mode + capability toggles), [editorInputActions.ts](stores/editorInputActions.ts) (stdin/argv/named input sets), [editorSaveActions.ts](stores/editorSaveActions.ts) (open/save/save-as), [editorCloseActions.ts](stores/editorCloseActions.ts) (close + bulk + rename), [saveTabsBeforeQuit.ts](stores/saveTabsBeforeQuit.ts) (Save All on quit; reports tabs left dirty) | `(set, get) => Pick<EditorState, …>` slices spread into `useEditorStore` |
| [resultStore.ts](stores/resultStore.ts)     | inline results, diagnostics, shared manual-run lifecycle, run timing, compare snapshots, variable scope |
| [notebookRunnerLockStore.ts](stores/notebookRunnerLockStore.ts) | in-memory claim on the shared JS/Python runner a running notebook cell holds; auto-run, manual runs and the Start prompt check it through `runnerBusy` (with the manual run as one busy rule) and `watchNotebookClaim` (a run learns it was preempted); notebook Stop respects it too |
| [consoleStore.ts](stores/consoleStore.ts)   | console entries and runtime output filters                        |
| [consoleEntryBatcher.ts](stores/consoleEntryBatcher.ts) | per-frame coalescing of streamed console entries into one `addEntries` update |
| [announcerStore.ts](stores/announcerStore.ts) | shared polite screen-reader announcer (drives `LiveAnnouncer`)   |
| [projectStore.ts](stores/projectStore.ts)   | active project lifecycle and explorer tree state                  |
| [projectTestStore.ts](stores/projectTestStore.ts) | transient capability binding, detection selection, native-execution gate, live output, per-test cases merged across scoped runs, the Failed only filter, the failed test the editor card shows (`focusedFailure`, set to the first failure of a file or single-test run), and active project-test run lifecycle |
| [projectTerminalStore.ts](stores/projectTerminalStore.ts) + [projectTerminalStream.ts](stores/projectTerminalStream.ts) | transient project binding, native-execution gate, up to 4 concurrent PTY session tabs with per-tab stop/close/restart lifecycle (store), and per-tab non-reactive bounded output streams (stream) so PTY output bypasses React re-renders; never persisted |
| [notebookStore.ts](stores/notebookStore.ts) | per-tab notebook cells, outputs, lazy stale state, persisted replay evidence, and active cell — thin assembly point that composes the focused notebook\* modules below |
| notebook split — [notebookStorePrimitives.ts](stores/notebookStorePrimitives.ts) (runtime-safe status/id leaf), [notebookReactivity.ts](stores/notebookReactivity.ts) (execution evidence, conservative invalidation, and persisted-ledger validation), [notebookStoreContext.ts](stores/notebookStoreContext.ts) (shared `NotebookSet`/`NotebookGet` types) + action factories: [notebookLifecycleActions.ts](stores/notebookLifecycleActions.ts) (create/install-imported/dispose/rename), [notebookCellActions.ts](stores/notebookCellActions.ts) (add/remove/undo-delete/update-source/transform/set-language/move), [notebookRunActions.ts](stores/notebookRunActions.ts) (outputs/run-status/duration/var-flow/execution-order/invalidation/clear/restart), [notebookUiActions.ts](stores/notebookUiActions.ts) (active-cell/scroll-top), [notebookSelectors.ts](stores/notebookSelectors.ts) (get-notebook/run-status/execution-order/active-cell) | `(set, get) => Pick<NotebookState, …>` slices spread into `useNotebookStore`; factories import runtime values from leaves, never back from the assembled store |
| [dependencyDetectionStore.ts](stores/dependencyDetectionStore.ts) + [useDependencyDetection.ts](hooks/useDependencyDetection.ts) + [dependencyDetectionRuntime.ts](hooks/dependencyDetectionRuntime.ts) | per-tab dependency cache/install state plus a startup-safe eligibility/debounce hook; parser loading and platform classification activate only when source may reference a package (Scratchpad execution can load its shared Acorn chunk independently) |
| [gitStore.ts](stores/gitStore.ts)           | git posture, per-file status cache, HEAD-change updates           |
| [executionHistoryStore.ts](stores/executionHistoryStore.ts) | run history, snapshots, capsules, comparison anchors, Compare runs records |
| [importedCapsuleStore.ts](stores/importedCapsuleStore.ts) | capsules opened from Import this session, listed by the capsule browser as not run; memory only |
| [presenterModeStore.ts](stores/presenterModeStore.ts) | session-only presenter/focus mode flag read at render time by the chrome |
| [commandBarSlotStore.ts](stores/commandBarSlotStore.ts) | the command bar's context and verb hosts and the surfaces claiming them |
| [bootstrapProgressStore.ts](stores/bootstrapProgressStore.ts) | live WASM runtime download progress feeding the action pill label |
| [commandHistoryStore.ts](stores/commandHistoryStore.ts) | per-session ring of executed palette actions (Cmd+; recent stack) |
| [explainPanelStore.ts](stores/explainPanelStore.ts) | the anchored explain panel's error, its pin and, per tab, one in-memory conversation per endpoint for the current error (never persisted, so code stays off storage); a new error or a closed tab drops them, and a failed first request is never kept, so Retry and a reopened panel start from the current preview |
| [debuggerStore.ts](stores/debuggerStore.ts) | runtime-agnostic persisted breakpoint modes/watch expressions plus session-only JS/TS/Python/Go/Rust paused frames, results and the previous pause the step changes compare with; `runtime/debuggerControlBridge.ts` routes controls while `runtime/nativeDebuggerBridge.ts` owns the shared lazy desktop lifecycle and the Python/Go/Rust wrappers supply runtime-specific bridges |
| [licenseStore.ts](stores/licenseStore.ts)   | license token, verification status, device/recovery metadata — thin factory+facade that picks web vs desktop and re-exports the public types |
| license split — shared leaves: [licenseTypes.ts](stores/licenseTypes.ts) (`LicenseStatus`/`ServerSyncState`/`RecoverHint`/`LicenseState` + status consts + `LicenseSet`/`LicenseGet`), [licenseBridge.ts](stores/licenseBridge.ts) (`readLicenseBridge` + `LicenseBridge`, including the single IPC Result compatibility adapter), [licenseWebVerify.ts](stores/licenseWebVerify.ts) (embedded Ed25519 key + local verify), [licenseServerMappers.ts](stores/licenseServerMappers.ts) (server verdict → local status), [licenseTokenHelpers.ts](stores/licenseTokenHelpers.ts) (issuedAt/issuedTo decode + stale-token pickup) | imported by both flows; no facade cycle |
| license split — web flow: [licenseWebActions.ts](stores/licenseWebActions.ts) (setLicenseToken/clearLicense/removeDevice/clearRecoverHint), [licenseWebRevalidate.ts](stores/licenseWebRevalidate.ts) (revalidate), [licenseWebStore.ts](stores/licenseWebStore.ts) (state creator + persist + cross-tab); desktop flow: [licenseDesktopStore.ts](stores/licenseDesktopStore.ts) (bridge-delegating, no persist) | the two stores never import each other |
| [licenseSelectors.ts](stores/licenseSelectors.ts) | non-React tier/status selectors (`currentEffectiveTier`, `resolveLiveLicenseStatus`) and exact-deadline + focus/visibility clock scheduler (`subscribeLicenseClock`, `getLicenseClockSnapshot`) for live `active -> grace -> expired` transitions; lives with the stores so store modules never import from `hooks/` |
| [licenseTrustCapture.ts](stores/licenseTrustCapture.ts) | records a `license` trust event on each verify (active/grace) or rejection (invalid, by reason code); wired by the facade so the seam stays thin |
| [envVarsStore.ts](stores/envVarsStore.ts)   | execution environment-variable tiers and validation state         |
| [workspaceRunReadyStore.ts](stores/workspaceRunReadyStore.ts) | whether the SQL / HTTP workspace has an open editor for toolbar Run |
| [httpOfflineQueueStore.ts](stores/httpOfflineQueueStore.ts) | HTTP sends held while offline: one request id each, in memory only |
| [workspaceSqlStore.ts](stores/workspaceSqlStore.ts) | activation-scoped SQL workspace queries (scratch and saved), open query tabs, results, run history, folded Explorer, imported table sources |
| [sqlConnectionsStore.ts](stores/sqlConnectionsStore.ts) | the desktop database connection catalog read from main (saved and session-only connections, Free count, keychain availability); never persisted in the renderer and never holds a password |
| [sqlExplorerDrawerStore.ts](stores/sqlExplorerDrawerStore.ts) | whether the SQL tab is too narrow for the Explorer beside the editor and whether its drawer is open; in memory, never persisted or synced; `toggleSqlExplorer` routes Cmd/Ctrl+B to the drawer or the folded Explorer |
| [sqlRemoteCatalogStore.ts](stores/sqlRemoteCatalogStore.ts) | each database connection's catalog as the Explorer reads it (schemas, objects, columns, object detail), in memory for the session; Refresh bumps a generation that drops late answers |
| [sqlQueryTabCount.ts](stores/sqlQueryTabCount.ts) | leaf handles on the lazy SQL store: the open query tab count for the Free tab budget (persisted slice until the store registers) and the live reset Clear everything calls |
| [workspaceToolStore.ts](stores/workspaceToolStore.ts) | activation-scoped HTTP workspace drafts, environments, collection variables and active request metadata; on desktop secret values of every scope persist blanked and live in the secret vault |
| [goLanguageStore.ts](stores/goLanguageStore.ts), [rustLanguageStore.ts](stores/rustLanguageStore.ts), [lspLanguageStoreFactory.ts](stores/lspLanguageStoreFactory.ts) | desktop LSP detection/status state for Go and Rust |
| [nativeExecutionGateStore.ts](stores/nativeExecutionGateStore.ts) | per-language native execution warning acknowledgements            |
| [nativeToolchainStore.ts](stores/nativeToolchainStore.ts) | session-only Go and Rust availability plus the folders searched; feeds the disabled Run reason and the Dock empty state, and asks main to pick a binary |
| [networkAskStore.ts](stores/networkAskStore.ts) | session-only per-tab answers and open questions for the network policy |
| [projectIndexStore.ts](stores/projectIndexStore.ts), [recentFilesStore.ts](stores/recentFilesStore.ts) | project indexing and recent-file ordering                         |
| [sessionStore.ts](stores/sessionStore.ts) | persisted editor-session snapshot, the pinned ask-mode snapshot and the one-at-a-time restore guard |
| [sessionRestore.ts](stores/sessionRestore.ts) | restore translation from saved tabs to editor tabs, loaded on the first restore |
| [holdVisibleResults.ts](stores/holdVisibleResults.ts) | starts a run with the previous run's answers kept on screen (`resultStore.keptAnswers`), out of the startup bundle; the editor overlay keeps them on the lines the run has not answered |
| [liveRunStore.ts](stores/liveRunStore.ts) | session-only: the latest live-line snapshot of each tab's run in flight (line, time on it, loop passes), dropped when the run settles |
| [dropRunStateWithItsTab.ts](stores/dropRunStateWithItsTab.ts) | drops a tab's answers (`resultStore.tabAnswers`) and run log (`resultStore.tabRuns`) when the tab closes; started by the lazy run and answer modules, out of the startup bundle |
| [tabLastAnswer.ts](stores/tabLastAnswer.ts), [lastAnswerSelectors.ts](stores/lastAnswerSelectors.ts) | writes each run's answer summary onto its tab (`utils/lastAnswer.ts`, loaded on the first run) and reads it for Start and the palette |
| [settingsStore.ts](stores/settingsStore.ts) | sanitized persisted preferences, theme/keymap packs, consent and onboarding flags — thin `create(persist(...))` assembly point that composes the focused settings\* modules below |
| settings split — pure helpers: [settingsStoreContext.ts](stores/settingsStoreContext.ts) (shared `SettingsSet`/`SettingsGet` types), [settingsDefaults.ts](stores/settingsDefaults.ts) (seed consts + `createInitialSettingsState`), [settingsSanitizers.ts](stores/settingsSanitizers.ts) (rehydrate/runtime value narrowing + `sanitizeShortcutOverrides`), [settingsPolicySanitizer.ts](stores/settingsPolicySanitizer.ts) (network and run policy), [settingsPersistence.ts](stores/settingsPersistence.ts) (`partialize` + consent mirror), [settingsMerge.ts](stores/settingsMerge.ts) (the persist `merge` rehydrate sanitizer) | leaf helpers the assembly + consumers import; no store-cycle |
| settings split — action factories: [settingsAppearanceActions.ts](stores/settingsAppearanceActions.ts) (theme/font/layout/keymap/shortcuts), [settingsRuntimeActions.ts](stores/settingsRuntimeActions.ts) (execution/runtime-mode/workflow/auto-log/timeout/ruby), [settingsPrivacyActions.ts](stores/settingsPrivacyActions.ts) (telemetry/clipboard consents + sensitive headers), [settingsSessionActions.ts](stores/settingsSessionActions.ts) (onboarding/tour/language/SQL workspace) | `(set[, get]) => Pick<SettingsState, …>` slices spread into `useSettingsStore` |
| identity theme switch: [identityThemeSwitch.ts](stores/identityThemeSwitch.ts) | the palette's Ink/Paper switch: flips polarity within the pair, applies the Ink pack from any other theme |
| [telemetryConsentSource.ts](utils/telemetryConsentSource.ts) + [telemetryPolicy.ts](utils/telemetryPolicy.ts) | dependency-neutral consent reader registered after settings-store construction; fails closed during bootstrap and keeps telemetry out of the eager settings graph |
| [uiStore.ts](stores/uiStore.ts)             | transient shell visibility, status notices, results dock, command-bar docking, floating positions |
| [statusNoticeQueue.ts](stores/statusNoticeQueue.ts) | pure rules for which status notice shows and which waits (priority, sticky decisions, repeats, backlog cap) |
| status notice API — [useStatusNotice.ts](hooks/useStatusNotice.ts) for React consumers and [statusNotice.ts](utils/statusNotice.ts) for imperative paths | tone-safe `info`/`success`/`warning`/`error` actions that preserve notice options while keeping direct store access out of producers |
| [commandBus.ts](stores/commandBus.ts) + [useCommandListener.ts](hooks/useCommandListener.ts) | closed-map, synchronous renderer commands with no replay/state updates; priority + handled fallback semantics keep app coordination off the global DOM event target |
| telemetry API — [useTelemetry.ts](hooks/useTelemetry.ts) for React consumers and [telemetry.ts](utils/telemetry.ts) for non-React layers | closed event names at call sites; a startup-safe facade checks consent and configuration before loading the full emitter |
| [updateStore.ts](stores/updateStore.ts)     | updater status, messages, last-check timing                       |
| [pluginStore.ts](stores/pluginStore.ts)     | local plugin discovery and diagnostics surface                    |
| [projectSearchStore.ts](stores/projectSearchStore.ts) / [projectReplaceStore.ts](stores/projectReplaceStore.ts) | project-wide search and replacement sessions |
| [snippetsStore.ts](stores/snippetsStore.ts), [recipeStore.ts](stores/recipeStore.ts), [lessonProgressStore.ts](stores/lessonProgressStore.ts) | user-created snippets, built-in recipe state, guided lesson progress |
| [trustEventStore.ts](stores/trustEventStore.ts) | Privacy + Trust event ledger surfaced in Settings                  |
| [utilityWorkspaceStore.ts](stores/utilityWorkspaceStore.ts), [utilityHistoryStore.ts](stores/utilityHistoryStore.ts), [utilityOutputStore.ts](stores/utilityOutputStore.ts), [utilityPipelineStore.ts](stores/utilityPipelineStore.ts), [utilityPipelineSend.ts](stores/utilityPipelineSend.ts), [utilityPopoutStore.ts](stores/utilityPopoutStore.ts) | Developer Utilities activation, history, output, pipeline, and desktop pop-out window state |
| [aiConfigStore.ts](stores/aiConfigStore.ts) | AI config on its own isolated `lingua-ai` persist boundary (v2): `mode` plus a Local and a My endpoint profile, with `endpoint`/`apiKey`/`model` derived from the active one; v1 migrates by host. Kept out of the settings blob/exports/capsules/telemetry; on desktop the My endpoint key lives in the encrypted secret vault and is omitted from the blob |
| [aiExplainCodeStore.ts](stores/aiExplainCodeStore.ts) | single open-request slot for the "Explain this code" dialog so the editor context-menu action and the command palette open the same consent-first dialog (`AiExplainCodeHost`); session-only |
| [aiEditSelectionStore.ts](stores/aiEditSelectionStore.ts) | single open-request slot for Edit with AI (`AiEditSelectionHost`): the file, the span, and the model URI and version Accept must still match; session-only |
| [askSqlStore.ts](stores/askSqlStore.ts) | open state of the SQL Ask AI dialog, so the header button and the empty-query starter prompts open the same dialog, a prompt with its question typed in; session-only |

### Console batch delivery

Manual execution queues console output per animation frame (a 16 ms timer when
animation frames are unavailable). Each entry retains its renderer-receipt time,
not the later flush time; callers with a timestamp can preserve it explicitly.
`addEntries` assigns IDs and equality hashes in one update and keeps adjacent
collapse semantics across batch boundaries. Every execution exit drains pending
output before settling, including failed validation and runner initialization.
Clearing the console invalidates older queued output without dropping lines received
after the clear. Undo restores only its captured snapshot, not discarded queued lines.
Background windows may delay frame delivery until execution ends or frames resume.
This optimization reduces console-store copies and notifications, not the separate
per-line result presentation work or the total retained console history.

### Project search limits and virtual rows

Project search displays at most 500 matches. It asks the filesystem bridge for
501 matches and discards the extra sentinel, so exactly 500 matches do not
produce a false truncation notice. Existing per-file and file-scan limits still
apply. A truncated result announces the same refine-query notice visually and
through the polite live region. Loading, errors, clearing and superseding
requests cannot retain an obsolete truncation flag.

File headers and matches share `useListWindow`; all row spacing must be inside
the measured border box, not external margins. Selection changes reveal the
chosen row, including an unmounted keyboard target. Manual scrolling must not
reveal the old selection again just because the window bounds changed.

`AppOverlays` warms only Quick Open during idle time, cancels pending warmup on
unmount and contains optional import failures. Command Palette and its utility
and export graphs remain demand-loaded. Component store reads must select a
slice; their lint rule composes with, rather than replaces, the renderer-wide
active-tab selector restrictions.

## Global action entry points

The Command Palette is the canonical text entry point for global actions. A
toolbar button, shortcut, empty state, status notice, or Settings CTA may expose
the same action contextually, but it must delegate to the same store/action
owner rather than maintain parallel state.

`components/CommandPalette/commandPaletteModel.ts` is the stable public model
facade. Its assembler visits six registries in a fixed order: `library`,
`workspace`, `artifacts`, `editor`, `application`, then `utilities`. Keep new
commands in the narrowest owning registry; do not import registry modules from
outside the Command Palette folder or reorder domains to group search results.
`tests/components/commandPaletteArchitecture.test.ts` locks the facade types,
domain exhaustiveness, static action ranking, unique IDs, dependency boundary,
and per-module line budgets.

Primary task contracts:

| Task | Canonical text entry | Contextual/direct entry | Keyboard entry | Interaction budget |
| --- | --- | --- | --- | --- |
| Run the active tab | `Run active tab` | command bar Run action | `Mod+Enter` | 1 direct or 3 through the palette |
| Change JS/TS runtime | `Switch runtime to …` | command bar Runtime menu | `Mod+Alt+M` cycles modes | 2 direct or 3 through the palette |
| Open a project | `Open project folder…` | Explorer empty state / ⋯ menu | Command Palette | 1 direct or 3 to the folder picker |
| Run project tests | `Run project tests` | Explorer Tests row | Command Palette | 2 direct: the Tests row, then Run all tests |
| Apply a license | `Apply license token` | license badge / Settings → Account | Command Palette | 5 through the palette, including paste + Apply |
| Restore a session | `Restore last session` when a snapshot exists | boot recovery notice | Command Palette | 1 direct or 3 through the palette |

`tests/components/CommandPalette.test.tsx` locks the palette budgets and action
ownership. `tests/components/SettingsModal.test.tsx` locks the lazy Settings
handoff and complete license-apply budget. Contextual controls have focused
component coverage in their owning feature.

## Naming conventions

Use the existing file names as the rule instead of introducing alternate patterns.

| Kind                             | Convention                           | Examples                                                          |
| -------------------------------- | ------------------------------------ | ----------------------------------------------------------------- |
| React components                 | `PascalCase.tsx`                     | `AppLayout.tsx`, `SettingsModal.tsx`, `ConsolePanel.tsx`          |
| Hooks                            | `useX.ts`                            | `useRunner.ts`, `useAutoRun.ts`, `useProjectWatchSync.ts`         |
| Zustand stores                   | `xStore.ts`                          | `editorStore.ts`, `resultStore.ts`, `updateStore.ts`              |
| Pure store helpers               | feature helper file beside the store | `projectTree.ts` beside `projectStore.ts`                         |
| Renderer utilities               | domain-oriented lowercase file/folder | `executionPresentation.ts`, `languageMeta.ts`, `magicComments/` |
| Shared presentational primitives | short semantic names                 | `chrome.tsx`, `keyboard.ts`                                       |

Prefer direct imports over renderer-wide barrel files. The historical
[`types/index.ts`](types/index.ts) entry point remains a compatibility surface,
while production consumers import the owning [`types/language.ts`](types/language.ts),
[`types/editor.ts`](types/editor.ts), [`types/console.ts`](types/console.ts),
[`types/execution.ts`](types/execution.ts), or
[`types/settings.ts`](types/settings.ts) leaf directly. New contracts belong in
the narrowest existing leaf; do not turn the compatibility facade back into an
implementation dependency. Narrow feature `index.ts` files may still assemble
one local domain; do not add new app-wide aggregation layers.

## Extraction guide

When a change grows, extract by ownership, not by line count alone.

| If the code mainly...                                             | Put it in...                                  | Why                                       |
| ----------------------------------------------------------------- | --------------------------------------------- | ----------------------------------------- |
| renders user-visible UI for one product surface                   | the owning feature folder under `components/` | keeps feature work local                  |
| coordinates React lifecycle, subscriptions, shortcuts, or autorun | `hooks/`                                      | keeps orchestration out of JSX and stores |
| persists or shares renderer state across surfaces                 | the nearest Zustand store in `stores/`        | preserves a single source of truth        |
| transforms data without React or Zustand concerns                 | `utils/` or a pure helper beside the store    | improves testability and reuse            |
| defines static catalogs or templates                              | `data/`                                       | separates content from orchestration      |
| bootstraps Monaco/editor-wide integration                         | `monaco.ts` or `components/Editor/*`          | keeps editor setup discoverable           |

### When to create a new store

Create a new store only if the state:

- is shared across multiple feature surfaces
- must survive local component remounts
- has its own lifecycle distinct from existing stores

Do not create a store when local component state or a derived selector from an existing store is enough.

### When to create a new hook

Create a hook when the logic:

- combines more than one store or external subscription
- needs cleanup or lifecycle wiring
- would make a component read like orchestration instead of UI

Do not create a hook for one or two trivial lines that are only used once.

### When to extract a pure helper

Extract a helper when the logic:

- can be tested without React
- has branching/formatting behavior that obscures the main flow
- is likely to be reused by more than one store, runner, or component

Examples already in the codebase:

- [`projectTree.ts`](stores/projectTree.ts) for file-tree shaping
- [`executionPresentation.ts`](utils/executionPresentation.ts) for output formatting
- [`runnerOutput.ts`](hooks/runnerOutput.ts) for console/loading messages

## Styling rules

### Where to put styles

| Need                                              | Preferred location                                                             |
| ------------------------------------------------- | ------------------------------------------------------------------------------ |
| Global tokens, shell classes, repeated primitives | [index.css](index.css) |
| One-off component layout/detail styling           | inline Tailwind classes in the owning component                                |
| Shared visual primitives                          | `components/ui` plus a matching class in `index.css` if reused widely          |
| Answer identity (motion tokens, leaders, numerals, run states) | `components/ui/identity.css`, imported by its primitives so it stays out of the initial bundle |

### Answer identity rules

- The pulse colour fills one control per screen; the run rail and the tab dot are its only other uses.
- Counts stay neutral (`ResultNumeral` tone `neutral`); `error` is the only value tone a numeral takes.
- Small caps (`TypeTag`) are for labels, never for values or counts.
- Value colours mark type only: booleans and `None` stay neutral, and `error` is the only red, so a gauge past its threshold fills in the number colour.
- No left accent bars: show state with a tint, weight, icon, full border or elevation. `tests/build/identityGlyphsMotion.test.ts` catches the border and inset-shadow forms; pseudo-element and positioned strips still need review.
- Motion: the pulse lights each line in 120 ms and the tick stays lit; an answer takes 160 ms (the leader draws, the value rises 4 px). Reduced motion removes the travel and values appear in place.
- Reduce Transparency: `index.css` resets every `backdrop-filter` from the base layer, so new blurs are covered. A blurred surface with a translucent fill also needs a solid fill under the preference: `--app-panel` becomes `--color-bg-panel`, overlay cards take `bg-surface`, and components add `reduce-transparency:bg-…` next to a translucent `bg-…/NN`. Glows drop their shadow: the running dot in `identity.css`, the About badge with `reduce-transparency:shadow-none`. `tests/build/reducedTransparency.test.ts` enforces the reset and the solid fills.

### How `index.css` is organized

`index.css` is intentionally split into four sections:

1. Theme tokens
2. Tailwind theme bridge
3. Base resets and browser/Electron globals
4. Reusable component classes

If you add a new global class, place it in the closest subsection instead of appending to the bottom.

### Styling heuristics

- Keep one-off spacing, layout, and visibility decisions inline with the owning component.
- Promote a pattern to `index.css` only when it is reused across surfaces and has stable semantics.
- Prefer semantic class names such as `surface-panel`, `status-pill`, or `field-shell` over screen-specific names.
- Use Tailwind's `sr-only` utility for content that remains an accessibility
  target: labels, headings, live regions, errors, and native file inputs that
  are the only keyboard-operable control inside a wrapping drop-zone label.
- When a visible button opens a native file input through `inputRef.click()`,
  the button is the single accessible target and the redundant input uses
  Tailwind's `hidden` utility. Do not leave both controls in the focus order or
  expose browser-owned `Choose File` copy beside the localized button.
- Do not invent an unbacked hiding class: it leaves internal copy and
  browser-native controls visible.
- Keep shared presentational components in `components/ui` dumb; product logic stays in feature folders.
- Every bespoke interactive control (chips, tree rows, status-bar segments, cell-row icon buttons, drop-zones, anything not built from the `.button-*` design-system classes) MUST carry a visible keyboard focus indicator. Reuse the shared `.focus-ring` class (defined in [index.css](index.css) beside the `.button-*` family) — or one of the `.button-*` / `.field-shell` primitives, which already include the ring — instead of hand-rolling a focus style. This keeps keyboard focus visible and consistent everywhere; do not invent a second ring recipe.

### Component states and shared vocabulary

- Buttons share one state rule in `index.css`: hover lifts 1px and steps the
  fill, pressed steps it again and settles, disabled drops the shadow, and
  focus is a 2px gap plus a 2px ring in the control's hue (`ring-accent-fg`,
  `ring-error-fg` for destructive). Transitions use `--duration-*` and
  `--curve-*`, which drop to 0ms under reduced motion.
- One saturated control per surface: `.button-primary` fills with the accent
  and takes ink by contrast (`--color-fg-on-accent`). `.action-pill-run` (Run,
  its chevron, SQL Run, HTTP Send, capsule Import) and RuntimeSelector's run
  segment use `--color-run*`, which is the accent in Classic
  and the pulse under `--color-pulse-on` in Ink and Paper; Scratchpad uses
  `--color-run-scratch*`. `tests/build/themeTokenContrast.test.ts` holds every
  workflow pair at 4.5:1 per theme. `.button-secondary`
  is surface plus hairline; `.button-ghost` is accent text with a tint on hover;
  `.button-danger` is red text until it sits inside a confirmation, where
  `.button-danger-solid` fills. Disabled primary uses the muted pair
  (`bg-bg-inset` + `text-fg-muted`) because a pale accent fails contrast.
- Elevation: `shadow-e0` flat, `shadow-e1` cards and panels, `shadow-e2` hover
  and selection, `shadow-e3` overlays, menus and the action pill. Do not reach
  for raw `shadow-*` sizes.
- The primary action shows its shortcut as a keycap inside the button; menus
  print keys right-aligned; destructive actions never show a key. Toolbar icons
  are 28px targets and list rows 24px; toggles are 36×20 with a 16px knob.
- Thesis: *signal, not chrome*. A control that does not serve the signal is chrome.
- One command surface per window: one field takes search and commands, and its
  results carry a group label so names never collide. That is the command
  palette, on `⌘⇧P`.
- Tab order follows reading order. The 44px target belongs to iOS and menu-bar
  apps in this family, not to this desktop app.
- Type and radius come from the tokens, with radii 4, 6, 10 and 14. Fonts are
  bundled in `public/fonts/` (rebuilt by `scripts/fonts/build-variable-fonts.sh`):
  `font-sans` is Recursive (MONO 0, weights 420–720), `font-display` is Fraunces
  (weights 340–520, no synthetic bold), and `font-mono` (`--font-code`) is
  JetBrains Mono. Under Ink or Paper with Recursive as the editor font,
  `useAppTheme` sets `data-code-font="recursive"` on the root and `--font-code`
  becomes Recursive with `--font-code-axes: 'MONO' 1`, so values and the console
  match Monaco. The axes inherit: pair every `var(--font-code)` rule with
  `font-variation-settings: var(--font-code-axes)` and every `var(--font-ui)` rule
  with `normal` (`tests/build/codeFontAxes.test.ts` enforces both). Inter stays
  bundled as the UI fallback; the editor font is a user setting.

  | Role | Size / weight | Font |
  | --- | --- | --- |
  | Page title | 28 / 700 | Recursive |
  | Tool name | 17 / 600 | Recursive |
  | Display title, result numeral | 26–88 / 340–520 | Fraunces |
  | Body | 13 / 420 | Recursive |
  | Code | 13 / 400 | JetBrains Mono |
  | Eyebrow | 10.5 / 700 | Recursive, uppercase |

- Value colours: `--color-value-{number,string,boolean,error,date,none}` and
  `--color-pulse-fg` follow the shell theme (Ink in dark, Paper in light);
  `--color-pulse` is a fill under `--color-pulse-on`. The fixed Ink and Paper
  palettes (`--color-ink-*`, `--color-paper-*`) hold ground, panel, raised,
  select and text 1–3 for the theme packs built on them.

- `tests/build/themeTokenContrast.test.ts` measures every text pair in both
  themes and `tests/shared/languagePackContrast.test.ts` every language chip;
  `pnpm run test:visual:web` compares the shared surfaces pixel by pixel.

## Common change paths

### Add or change a visible renderer feature

1. Start in the owning feature folder under `components/`.
2. Update the nearest Zustand store if state ownership changes.
3. Update hooks if the behavior spans shortcuts, autorun, or runtime orchestration.
4. Update i18n keys for visible text.
5. Update docs if the change touches shortcuts, runner behavior, layout behavior, or workflows.

### Change execution behavior

Touch these areas together:

- [`hooks/useRunner.ts`](hooks/useRunner.ts)
- [`runtime/execute/resolveRunPlan.ts`](runtime/execute/resolveRunPlan.ts) and
  [`hooks/autoRunExecution.ts`](hooks/autoRunExecution.ts), which build the
  `ExecutionContext` every runner receives
- the matching step in [`runtime/execute/`](runtime/execute) when manual Run
  output, history or telemetry changes
- [`stores/resultStore.ts`](stores/resultStore.ts)
- the relevant file in [`runners/`](runners)
- [`utils/executionPresentation.ts`](utils/executionPresentation.ts) when output formatting changes

### Change notebook behavior

Touch these areas together:

- [`components/Notebook/`](components/Notebook) for visible cell, toolbar, command-mode, and export UX
- [`stores/notebookStore.ts`](stores/notebookStore.ts) for cells, outputs, stale state, execution-ledger persistence, and active cell
- [`stores/notebookReactivity.ts`](stores/notebookReactivity.ts) for conservative document-order invalidation and validated replay evidence
- [`runtime/notebookSession.ts`](runtime/notebookSession.ts) for shared sandbox and per-cell execution semantics
- [`hooks/useNotebookRun.ts`](hooks/useNotebookRun.ts) for run ranges, explicit stale-prefix replay, timing, telemetry, and variable-flow chips

### Change editor behavior

Touch these areas together:

- [`components/Editor/CodeEditor.tsx`](components/Editor/CodeEditor.tsx)
- [`components/Editor/editorOptions.ts`](components/Editor/editorOptions.ts)
- [`monaco.ts`](monaco.ts)
- completion providers in [`components/Editor/completionProviders/`](components/Editor/completionProviders)

### Change file or project navigation

Touch these areas together:

- [`components/QuickOpen/`](components/QuickOpen) for open-tab, recent-file, and project-index navigation UX
- [`components/ProjectSearch/`](components/ProjectSearch) and [`components/ProjectReplace/`](components/ProjectReplace) for project-wide content search flows
- [`stores/projectIndexStore.ts`](stores/projectIndexStore.ts), [`hooks/useProjectIndexSync.ts`](hooks/useProjectIndexSync.ts), and [`stores/recentFilesStore.ts`](stores/recentFilesStore.ts) for index freshness and recency ordering
- [`stores/projectStore.ts`](stores/projectStore.ts) when the change touches root capabilities, file-tree lifecycle, or watcher behavior

### Change shell or modal behavior

Touch these areas together:

- [`App.tsx`](App.tsx) for top-level overlay ownership
- [`components/Layout/AppLayout.tsx`](components/Layout/AppLayout.tsx) for shell layout and panel structure
- [`components/Settings/pendingSettingsTab.ts`](components/Settings/pendingSettingsTab.ts) for opening a specific Settings tab across the lazy overlay boundary; use `requestSettingsTab(...)` instead of delaying `settings.navigate` with timers or animation frames
- [`stores/uiStore.ts`](stores/uiStore.ts) for transient shell state
- [`index.css`](index.css) if the change introduces a shared shell primitive

## Testing map

Keep tests close to the behavior they validate, even though the repository uses a top-level `tests/` directory.

| Change area                             | Tests to check first                                                          |
| --------------------------------------- | ----------------------------------------------------------------------------- |
| Monaco/editor bootstrap                 | `tests/monaco.test.ts`, `tests/completionProviders.test.ts`                   |
| Shell layout and modal behavior         | `tests/components/AppLayout.test.tsx`, relevant modal tests                   |
| Settings UX                             | `tests/components/SettingsModal.test.tsx` plus section-specific tests         |
| File/project tree logic                 | `tests/stores/projectStore.test.ts`, tree-related component tests             |
| File/project navigation                 | `tests/components/QuickOpen.test.tsx`, `tests/components/ProjectSearch.test.tsx`, `tests/hooks/useProjectIndexSync.test.tsx`, `tests/stores/projectIndexStore.test.ts`, `tests/stores/recentFilesStore.test.ts` |
| Project test discovery and execution    | `tests/main/projectTests.test.ts`, `tests/stores/projectTestStore.test.ts`, `tests/components/TestsPanel.test.tsx` |
| Project terminal lifecycle              | `tests/main/projectTerminal.test.ts`, `tests/stores/projectTerminalStore.test.ts`, `tests/components/ProjectTerminal/ProjectTerminalPanel.test.tsx`, `tests/components/AppLayout.test.tsx` |
| Execution formatting and inline results | `tests/utils/executionPresentation.test.ts`, runner tests, results dock tests |
| Notebook behavior                       | `tests/stores/notebookStore.test.ts`, `tests/renderer/runtime/notebookSession.test.ts`, `tests/hooks/useNotebookRun.test.ts`, `tests/components/Notebook/*` |
| HTTP / SQL workspaces                   | `tests/renderer/runtime/httpClient.test.ts`, `tests/renderer/runtime/duckdbClient.test.ts`, `tests/renderer/runtime/sqlRemote.test.ts`, workspace component tests |
| Language intelligence                   | `tests/languageIntelligence/*.test.ts`, `tests/languageSupportRegistry.test.ts` |
| Licensing / server services             | `tests/services/*.test.ts`, license section/device component tests            |
| i18n copy plumbing                      | `pnpm run check:i18n` and `pnpm run check:i18n:copy`                          |
| Static runtime module boundaries        | `tests/build/staticImportCycles.test.ts`, `pnpm run check:deadcode`            |

## Anti-patterns to avoid

- Putting feature state into `App.tsx` when a store already owns that concept.
- Adding generic `shared`, `helpers`, or app-wide barrel layers that hide ownership.
- Importing an assembled store from one of its own action factories; move the
  shared runtime value to a dependency-neutral leaf or inject the dependency.
- Replacing a deliberate dynamic-import activation boundary with an eager
  import. The static graph guard excludes dynamic imports because they break
  initialization cycles by design.
- Storing translated labels in store state instead of resolving them at render time.
- Mixing React orchestration, pure formatting, and side-effectful runtime work in one file.
- Adding global CSS for a pattern that only exists in one component.

## Change hygiene

- Keep feature copy resolved at render sites with `t(...)`; do not store translated labels in config/state.
- Prefer pure helpers beside the store when tree shaping or result formatting gets complex.
- Preserve the current feature-folder organization; avoid generic barrel-style “shared app utils” growth.
- If a file crosses roughly 250-300 lines and has more than one concern, split by feature boundary, not by arbitrary helper extraction.

## Related documents

- [README.md](../../README.md) for setup, build, validation, and release operations
- [ARCHITECTURE.md](../../docs/ARCHITECTURE.md) for the process model and IPC contract, project lifecycle and watching, execution and debugging, SQL, HTTP and notebook boundaries

Project Go/Rust definition/reference providers synchronize dirty buffers and reject version, cancellation and root changes. CodeEditor owns stable Go/Rust model paths and capability-backed navigation opening; dirty tabs are reused, not overwritten.

- [`hooks/useLspProjectDocuments.ts`](hooks/useLspProjectDocuments.ts) keeps authorized project buffers synchronized while tabs remain open, independent of editor focus; standalone LSP documents retain active-model ownership.

`components/Editor/lspEditorOpener.ts` owns project-authorized navigation opens and only queues a range after the destination actually becomes active.

[`components/CapsuleList/CapsuleRegressionExportDialog.tsx`](components/CapsuleList/CapsuleRegressionExportDialog.tsx) owns explicit project-target selection, content review and inert suite inspection/export. Shared capsuleRegressionSuite.ts is the v1 parser; CLI execution is a separate user action.

### Notebook document actions

`stores/editorDocumentSave.ts` adopts saved document metadata without dropping in-flight edits.
`stores/notebookDocumentDrafts.ts` flushes mounted cell drafts before manual save and close.
`stores/notebookDocumentPersistence.ts` computes canonical document snapshots for synchronous dirty tracking.
`stores/notebookDocumentWrite.ts` owns capability-backed manual commits and conflict results.
`stores/notebookConflictActions.ts` builds the Reload / Save As actions on a conflict notice, kept off the startup graph.
`stores/notebookDocumentRecovery.ts` reconciles recovered documents with current disk evidence. `NotebookDocumentActions` routes toolbar
gestures through existing editor save actions and shortcuts. notebookStore remains
the sole live cell/output owner; FileTab.content is its last saved canonical v1
baseline, with notebookDocumentHash as the last disk hash. Session restore and
projectWatchReload preserve dirty cells and install reopened output as stale,
without restoring kernel memory or executing imported code. Export stays separate
and never marks a document as project-saved. See ARCHITECTURE.md for commit semantics.

`hooks/notebookDocumentExternalReload.ts` loads notebook-only hash and reload evidence on a real watch event, preserving the cold-load budget.

`stores/notebookDocumentOpen.ts` prepares and installs selected notebook documents lazily, without execution.

`stores/editorDocumentOpen.ts` owns capability-backed open gestures behind the explicit dispatcher; the existing deduplication and tab-budget checks remain intact.
