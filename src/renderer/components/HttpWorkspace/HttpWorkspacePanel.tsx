/**
 * Root component of the HTTP workspace editor tab.
 * Request list beside the editor; the response sits under the editor, or in a
 * third column once the workspace is wide enough to give it 560 px.
 *
 * Wires the store actions to the sub-components, which stay purely
 * presentational. Sends, chains and pipelines run in `httpWorkspaceRunner`,
 * so they outlive this panel when another tab takes the editor area.
 */

import { Group, Panel, useDefaultLayout, type GroupImperativeHandle } from 'react-resizable-panels';
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useWidthTier } from '../../hooks/useWidthTier';
import { ResizeHandle } from '../ui/ResizeHandle';
import { cn } from '../../utils/cn';
import { useWorkspaceToolStore } from '../../stores/workspaceToolStore';
import { HttpStarterRequests } from './HttpStarterRequests';
import { isPristineRequest, type StarterPatch } from './httpStarters';
import {
  createBlankHttpRequest,
  type HttpRequestV1,
} from '../../../shared/httpWorkspaceSchema';
import { environmentColor } from '../../../shared/httpEnvironment';
import { HttpEmptyState } from './HttpEmptyState';
import { HttpRequestList } from './HttpRequestList';
import { HttpRequestEditor } from './HttpRequestEditor';
import { HttpResponsePreview } from './HttpResponsePreview';
import type { JsonSegment } from './httpJsonTreeModel';
import type { HttpCaptureTarget } from './useHttpTreeCapture';
import { useHttpOfflineSend } from './useHttpOfflineSend';
import { snapshotChanges } from '../../../shared/httpSnapshot';
import type { HttpEnvironmentFocus } from './httpScopes';
import { HttpResponseHistory } from './HttpResponseHistory';
import { HttpEnvironmentManager } from './HttpEnvironmentManager';
import { HttpEnvironmentSelector } from './HttpEnvironmentSelector';
import { ENVIRONMENT_TINTS } from './httpScopeColors';
import { CommandBarSlot } from '../Chrome/CommandBarSlot';
import { HttpPipelineManager } from './HttpPipelineManager';
import { runHttpPipeline, sendHttpRequest, stopHttpExecution, useHttpRunStore } from './httpWorkspaceRunner';

export interface HttpWorkspacePanelProps {
  /**
   * SQL/HTTP MODEL rework — the HTTP surface is a single COLLECTION
   * workspace tab, not one tab per request. `tabId` (the stable
   * workspace tab id) is accepted for the AppLayout / view mount but is
   * NOT a request binding: the editor + response columns bind to the
   * STORE's `activeRequestId`, driven entirely by the in-panel rail.
   * Retained only for call-site compatibility; the panel ignores it for
   * selection.
   */
  tabId?: string;
}

/**
 * Up to 600 px the request list sits above the editor; from 1760 px a 560 px response column still
 * leaves the editor room for test answers. In between, the response sits under the editor.
 */
const WIDTH_TIERS = [601, 1760] as const;
const RESIZE_TARGET = { coarse: 24, fine: 24 };
const SIDEBAR_PANELS = ['http-request-list', 'http-request-main'];
const SIDEBARS = {
  side: { layoutId: 'lingua-http-workspace-sidebar-layout', axis: 'horizontal', handle: 'vertical', listMin: 200, listMax: 360, mainMin: 320, layout: { 'http-request-list': 20, 'http-request-main': 80 } },
  top: { layoutId: 'lingua-http-workspace-narrow-layout', axis: 'vertical', handle: 'horizontal', listMin: 96, listMax: '45%', mainMin: 344, layout: { 'http-request-list': 24, 'http-request-main': 76 } },
} as const;
const MAIN_PANELS = ['http-request-editor', 'http-response-preview'];
const SPLITS = {
  columns: { layoutId: 'lingua-http-workspace-columns-layout', axis: 'horizontal', handle: 'vertical', editorMin: 320, responseMin: 560, border: 'border-l', layout: { 'http-request-editor': 56, 'http-response-preview': 44 } },
  stacked: { layoutId: 'lingua-http-workspace-stacked-layout', axis: 'vertical', handle: 'horizontal', editorMin: 160, responseMin: 180, border: 'border-t', layout: { 'http-request-editor': 42, 'http-response-preview': 58 } },
} as const;

export function HttpWorkspacePanel(_props: HttpWorkspacePanelProps = {}) {
  const { t } = useTranslation();
  const rootRef = useRef<HTMLDivElement>(null);
  const tier = useWidthTier(rootRef, WIDTH_TIERS, WIDTH_TIERS.length);
  const split = tier === WIDTH_TIERS.length ? SPLITS.columns : SPLITS.stacked;
  const narrow = tier === 0;
  const sidebar = narrow ? SIDEBARS.top : SIDEBARS.side;
  const columns = split === SPLITS.columns;
  // History follows the request list only where the list has the height for it.
  const historyBesideList = !columns && !narrow;
  // Sizes persist per arrangement: they split each pane along different axes.
  // Only drags are saved, so the unmeasured first pass never clamps the other arrangement's sizes.
  const sidebarLayout = useDefaultLayout({ id: sidebar.layoutId, panelIds: SIDEBAR_PANELS, storage: localStorage, onlySaveAfterUserInteractions: true });
  const mainLayout = useDefaultLayout({ id: split.layoutId, panelIds: MAIN_PANELS, storage: localStorage, onlySaveAfterUserInteractions: true });
  const sidebarGroupRef = useRef<GroupImperativeHandle | null>(null);
  const mainGroupRef = useRef<GroupImperativeHandle | null>(null);
  const previousRef = useRef({ split, sidebar });
  useLayoutEffect(() => {
    // A Group keeps its last layout across an orientation flip; restore this arrangement's own.
    const previous = previousRef.current;
    previousRef.current = { split, sidebar };
    if (previous.sidebar !== sidebar) sidebarGroupRef.current?.setLayout(sidebarLayout.defaultLayout ?? sidebar.layout);
    if (previous.split !== split) mainGroupRef.current?.setLayout(mainLayout.defaultLayout ?? split.layout);
  }, [split, sidebar, sidebarLayout.defaultLayout, mainLayout.defaultLayout]);
  const requests = useWorkspaceToolStore(state => state.requests);
  const pipelineCount = useWorkspaceToolStore(state => state.httpPipelines.length);
  const activeRequestId = useWorkspaceToolStore(state => state.activeRequestId);
  const executingRequestId = useWorkspaceToolStore(state => state.executingRequestId);
  // A request counts as running while its chain sends the sources, so Send turns into Stop.
  const chainRunningFor = useHttpRunStore(state => state.chainRunningFor);
  const isExecuting =
    activeRequestId !== null && (executingRequestId === activeRequestId || chainRunningFor === activeRequestId);
  const responsesByRequestId = useWorkspaceToolStore(state => state.responsesByRequestId);
  const collectionVariables = useWorkspaceToolStore(state => state.collectionVariables);
  // Environments + active selection drive the
  // selector, the resolution preview, and send-time interpolation.
  const environments = useWorkspaceToolStore(state => state.environments);
  const activeEnvironmentId = useWorkspaceToolStore(state => state.activeEnvironmentId);
  const environmentColorName = environmentColor(environments.find(env => env.id === activeEnvironmentId));
  const environmentTint = environmentColorName ? ENVIRONMENT_TINTS[environmentColorName] : undefined;
  const [isManagerOpen, setIsManagerOpen] = useState<boolean>(false);
  const [managerFocus, setManagerFocus] = useState<HttpEnvironmentFocus | null>(null);
  const [isPipelineManagerOpen, setIsPipelineManagerOpen] = useState(false);
  const pipelineRun = useHttpRunStore(state => state.pipelineRun);
  const livePreview = useHttpRunStore(state => state.livePreview);
  // The runner asks for the manager from a notice, which can be clicked while another tab is open.
  const requestedFocus = useHttpRunStore(state => state.managerFocus);
  const [handledFocus, setHandledFocus] = useState<HttpEnvironmentFocus | null>(null);
  if (requestedFocus && requestedFocus !== handledFocus) {
    setHandledFocus(requestedFocus);
    setManagerFocus(requestedFocus);
    setIsManagerOpen(true);
  }
  useEffect(() => {
    if (requestedFocus) useHttpRunStore.setState({ managerFocus: null });
  }, [requestedFocus]);
  // Which response in the active request's history the preview shows.
  // 0 = newest (the default, which the live preview lands on). Reset to
  // newest whenever the active request changes or a new run records.
  const [historyIndex, setHistoryIndex] = useState<number>(0);
  const captureTargetRef = useRef<HttpCaptureTarget | null>(null);
  // The (request id + newest response) the index is anchored to. Stored
  // as state (not a ref) so the documented "adjust state during render"
  // reset pattern fires exactly once per change.
  const [historyAnchor, setHistoryAnchor] = useState<string>('');

  // SQL/HTTP MODEL rework — the rail is the single source of collection
  // navigation. On mount (and whenever the active id is cleared while
  // requests remain — e.g. after a delete that left no active), auto-
  // select the first request so the editor is never blank when the
  // collection is non-empty. Mirrors Insomnia reopening onto the top
  // request.
  useEffect(() => {
    const store = useWorkspaceToolStore.getState();
    if (store.activeRequestId !== null) return;
    const first = store.requests[0];
    if (first) store.setActiveRequest(first.id);
  }, [requests.length, activeRequestId]);

  // SQL/HTTP MODEL rework — the editor + response columns bind to the
  // store's `activeRequestId`, the single source of collection
  // navigation driven by the rail. The container tab owns the whole
  // collection, not one request, so there is no per-tab pin.
  const activeRequest: HttpRequestV1 | undefined = useMemo(
    () => requests.find(r => r.id === activeRequestId),
    [requests, activeRequestId]
  );
  const activeHistory = useMemo(
    () => (activeRequest ? (responsesByRequestId[activeRequest.id] ?? []) : []),
    [activeRequest, responsesByRequestId]
  );

  // Snap the selected history row back to the newest (index 0) when the
  // active request switches or a fresh run lands at the top. Adjusting
  // state during render (the documented alternative to a reset effect)
  // avoids the extra commit + the cascading-render lint.
  const newestRecordedAt = activeHistory[0]?.recordedAt;
  const nextHistoryAnchor = `${activeRequestId ?? ''}:${newestRecordedAt ?? ''}`;
  if (historyAnchor !== nextHistoryAnchor) {
    setHistoryAnchor(nextHistoryAnchor);
    if (historyIndex !== 0) setHistoryIndex(0);
  }

  // Clamp the selected index to the current history length, then resolve
  // the shown response. The store records newest-first, so index 0 is
  // the live response; selecting an older history row shows its
  // metadata (the LRU stripped the body off non-newest entries).
  const safeHistoryIndex = historyIndex < activeHistory.length ? historyIndex : 0;
  const activeResponse =
    livePreview?.requestId === activeRequestId && isExecuting
      ? livePreview.response
      : activeHistory[safeHistoryIndex];
  // Older history rows have no body left to compare or keep.
  const snapshotsShown = safeHistoryIndex === 0;
  const storedSnapshot = activeRequest?.snapshot;
  // Undefined when there is no snapshot to compare the shown response with.
  const changes = useMemo(
    () => (snapshotsShown && storedSnapshot && activeResponse ? snapshotChanges(storedSnapshot, activeResponse) : undefined),
    [snapshotsShown, storedSnapshot, activeResponse]
  );

  // SQL/HTTP MODEL rework — a new request is a row in the collection,
  // NOT a new editor tab. `createRequest` appends it and selects it (the
  // store sets `activeRequestId` to the new id); the rail re-renders and
  // the editor binds to it. Default name stays empty (not localised) so a
  // language switch never shows a bilingual list; the list renderer falls
  // back to the localised placeholder for unnamed requests.
  const handleCreate = useCallback(() => {
    const req = createBlankHttpRequest({
      id: crypto.randomUUID(),
      name: '',
    });
    useWorkspaceToolStore.getState().createRequest(req);
  }, []);

  // SQL/HTTP MODEL rework — selecting a rail row moves the store's active
  // request. The rail is the single source of collection navigation;
  // every request (including the full set an importer drops in) is a
  // first-class, directly-selectable row — no per-request FileTab, no
  // promotion dance, no budget gate.
  const handleSelect = useCallback((id: string) => {
    useWorkspaceToolStore.getState().setActiveRequest(id);
  }, []);

  const handleRename = useCallback((id: string, name: string) => {
    useWorkspaceToolStore.getState().updateRequest(id, { name });
  }, []);

  // Duplicate a rail row — clone the request under a fresh id and a
  // "(copy)" suffix, then select the clone. The clone carries the full
  // builder state (method, URL, params, auth, headers, body) but NOT
  // the response history (a new request starts with a clean slate).
  const handleDuplicate = useCallback(
    (id: string) => {
      const store = useWorkspaceToolStore.getState();
      const source = store.getRequest(id);
      if (!source) return;
      const now = new Date().toISOString();
      const baseName =
        source.name.length > 0 ? source.name : t('httpWorkspace.requestList.rename.placeholder');
      const {
        projectSourcePath: _dropPath,
        projectSourceRoot: _dropRoot,
        projectSourceHash: _dropHash,
        projectSourceFileHash: _dropFileHash,
        ...sourceWithoutLink
      } = source;
      const clone: HttpRequestV1 = {
        ...sourceWithoutLink,
        id: crypto.randomUUID(),
        name: t('httpWorkspace.requestList.duplicate.name', { name: baseName }),
        createdAt: now,
        updatedAt: now,
      };
      store.createRequest(clone);
    },
    [t]
  );

  // SQL/HTTP MODEL rework — deleting a rail row removes the request from
  // the collection. `deleteRequest` drops it + its response history and
  // re-points `activeRequestId` to the next surviving request (or null).
  // The workspace tab is unaffected — closing the tab is a separate
  // gesture that leaves the collection intact.
  const handleDelete = useCallback((id: string) => {
    useWorkspaceToolStore.getState().deleteRequest(id);
  }, []);

  // Patch the request the editor names explicitly, never a
  // closed-over `activeRequest` that may have switched during the
  // editor's debounce quiet window. `updateRequest` no-ops on an
  // unknown id, so a flush for a just-deleted request is harmless.
  const handlePatch = useCallback((requestId: string, patch: Partial<HttpRequestV1>) => {
    useWorkspaceToolStore.getState().updateRequest(requestId, patch);
  }, []);
  // The editor keeps a draft of the request, so a starter remounts it from the patched request.
  const [editorGeneration, setEditorGeneration] = useState(0);
  const applyStarter = (request: HttpRequestV1, patch: StarterPatch) => {
    handlePatch(request.id, patch);
    setEditorGeneration(generation => generation + 1);
    // The old editor flushes its pending draft as it unmounts; the starter goes in again after that.
    window.setTimeout(() => handlePatch(request.id, patch), 0);
  };

  const { sendFromEditor, queueFor, stopDrain } = useHttpOfflineSend(sendHttpRequest);

  const handleStop = useCallback(() => {
    stopHttpExecution();
    stopDrain();
  }, [stopDrain]);

  const handleSelectEnvironment = useCallback((id: string | null) => {
    useWorkspaceToolStore.getState().setActiveEnvironment(id);
  }, []);

  const handleManageEnvironment = useCallback((focus?: HttpEnvironmentFocus) => {
    setManagerFocus(focus ?? null);
    setIsManagerOpen(true);
  }, []);

  const history = <HttpResponseHistory history={activeHistory} selectedIndex={safeHistoryIndex} onSelect={setHistoryIndex} />;
  // Stacked, the history moves to the sidebar so the response keeps its height.
  const requestList = (
    <HttpRequestList
      requests={requests}
      activeRequestId={activeRequestId}
      onSelect={handleSelect}
      onCreate={handleCreate}
      onRename={handleRename}
      onDuplicate={handleDuplicate}
      onDelete={handleDelete}
      onOpenPipelines={() => setIsPipelineManagerOpen(true)}
      pipelineCount={pipelineCount}
      footer={historyBesideList ? history : undefined}
      edge={narrow ? 'bottom' : 'right'}
    />
  );
  const requestEditor = activeRequest ? (
    <HttpRequestEditor
      key={editorGeneration}
      request={activeRequest}
      onPatch={handlePatch}
      onSend={sendFromEditor}
      onStop={handleStop}
      isExecuting={isExecuting}
      environments={environments}
      activeEnvironmentId={activeEnvironmentId}
      onManageEnvironment={handleManageEnvironment}
      captureTargetRef={captureTargetRef}
      {...(activeResponse ? { response: activeResponse } : {})}
      latestResponse={snapshotsShown}
      {...(changes ? { snapshotChanges: changes.length } : {})}
      queue={queueFor(activeRequest)}
    />
  ) : (
    <HttpEmptyState onCreate={handleCreate} />
  );
  const responsePane = (
    <div className="flex h-full min-h-0 flex-col">
      <div className="min-h-0 flex-1">
        <HttpResponsePreview
          response={activeResponse}
          requestName={activeRequest?.name}
          {...(activeRequest && isPristineRequest(activeRequest)
            ? { starters: <HttpStarterRequests onApply={starter => applyStarter(activeRequest, starter)} /> }
            : {})}
          isExecuting={isExecuting}
          requestSummary={
            activeRequest
              ? `${
                  activeRequest.transport === 'websocket'
                    ? 'WebSocket'
                    : activeRequest.transport === 'sse'
                      ? 'SSE'
                      : activeRequest.method
                } ${activeRequest.url}`
              : undefined
          }
          previous={activeHistory[safeHistoryIndex + 1]}
          captures={activeRequest?.captures}
          {...(activeRequest
            ? { onCaptureValue: (path: string, segments: readonly JsonSegment[]) => captureTargetRef.current?.(path, segments) }
            : {})}
          {...(activeRequest && snapshotsShown
            ? {
                snapshots: {
                  snapshot: activeRequest.snapshot,
                  changes: changes ?? [],
                  onChange: snapshot => useWorkspaceToolStore.getState().updateRequest(activeRequest.id, { snapshot }),
                },
              }
            : {})}
        />
      </div>
      {historyBesideList ? null : history}
    </div>
  );

  return (
    <div data-testid="http-workspace-panel" className="relative flex h-full min-w-0 flex-col">
      <CommandBarSlot slot="context">
        <HttpEnvironmentSelector
          environments={environments}
          activeEnvironmentId={activeEnvironmentId}
          onSelect={handleSelectEnvironment}
          onManage={() => handleManageEnvironment()}
          {...(environmentTint ? { tint: environmentTint } : {})}
        />
      </CommandBarSlot>
      <div
        ref={rootRef}
        data-testid="http-workspace-body"
        data-layout={columns ? 'columns' : narrow ? 'narrow' : 'stacked'}
        className="min-h-0 flex-1"
      >
        {/* One tree for every layout: only orientations flip, so the list, editor and response keep their state. */}
        <Group
          groupRef={sidebarGroupRef}
          orientation={sidebar.axis}
          defaultLayout={sidebarLayout.defaultLayout}
          onLayoutChanged={sidebarLayout.onLayoutChanged}
          resizeTargetMinimumSize={RESIZE_TARGET}
          className="h-full"
        >
          <Panel id="http-request-list" defaultSize={`${sidebar.layout['http-request-list']}%`} minSize={sidebar.listMin} maxSize={sidebar.listMax}>
            {requestList}
          </Panel>
          <ResizeHandle orientation={sidebar.handle} />
          <Panel id="http-request-main" defaultSize={`${sidebar.layout['http-request-main']}%`} minSize={sidebar.mainMin}>
            <Group
              groupRef={mainGroupRef}
              orientation={split.axis}
              defaultLayout={mainLayout.defaultLayout}
              onLayoutChanged={mainLayout.onLayoutChanged}
              resizeTargetMinimumSize={RESIZE_TARGET}
              className="h-full"
            >
              <Panel id="http-request-editor" defaultSize={`${split.layout['http-request-editor']}%`} minSize={split.editorMin}>
                {requestEditor}
              </Panel>
              <ResizeHandle orientation={split.handle} />
              <Panel id="http-response-preview" defaultSize={`${split.layout['http-response-preview']}%`} minSize={split.responseMin}>
                <div className={cn('h-full border-border-subtle', split.border)}>{responsePane}</div>
              </Panel>
            </Group>
          </Panel>
        </Group>
      </div>
      {isManagerOpen ? (
        <HttpEnvironmentManager
          environments={environments}
          onClose={() => setIsManagerOpen(false)}
          focus={managerFocus}
          onCreate={env => useWorkspaceToolStore.getState().createEnvironment(env)}
          onUpdate={(id, patch) => useWorkspaceToolStore.getState().updateEnvironment(id, patch)}
          onUpdateVariables={(id, updater) =>
            useWorkspaceToolStore.getState().updateEnvironmentVariables(id, updater)
          }
          onDelete={id => useWorkspaceToolStore.getState().deleteEnvironment(id)}
          onDuplicate={id =>
            useWorkspaceToolStore
              .getState()
              .duplicateEnvironment(
                id,
                crypto.randomUUID(),
                t('httpWorkspace.environment.manager.copySuffix')
              )
          }
          onExport={id => useWorkspaceToolStore.getState().exportEnvironmentJson(id)}
          onImport={json => useWorkspaceToolStore.getState().importEnvironmentJson(json)}
          scopes={{
            collectionVariables,
            onUpdateCollection: updater => useWorkspaceToolStore.getState().updateCollectionVariables(updater),
          }}
        />
      ) : null}
      {isPipelineManagerOpen ? (
        <HttpPipelineManager
          onClose={() => setIsPipelineManagerOpen(false)}
          run={pipelineRun}
          onRun={pipeline => void runHttpPipeline(pipeline)}
          onStop={handleStop}
        />
      ) : null}
    </div>
  );
}
