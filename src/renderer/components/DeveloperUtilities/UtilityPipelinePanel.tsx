/**
 * Utility Pipelines panel.
 *
 * 3-section layout inside the Developer Utilities workspace, stacked when
 * the panel is too narrow for the columns:
 *
 *   - LEFT  : pipeline list (create / select / rename / duplicate /
 *             delete / import / export).
 *   - CENTER: step editor (sortable via @dnd-kit drag handles),
 *             Add step button, Save as JS snippet, Run button,
 *             input textarea.
 *   - RIGHT : streaming result table with per-step status + output.
 *
 * Wires the persisted store (`useUtilityPipelineStore`), the run
 * hook (`useUtilityPipelineRun`), and the closed-enum telemetry
 * emit (`utility.pipeline_executed`).
 */

import { FREE_TIER_LIMITS } from '../../../shared/entitlements';
import { ProChip } from '../ui/ProChip';
import { Code2, PlayCircle, Plus } from 'lucide-react';
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ChangeEvent,
} from 'react';
import { useTranslation } from 'react-i18next';
import {
  DndContext,
  KeyboardSensor,
  PointerSensor,
  closestCenter,
  useSensor,
  useSensors,
  type DragEndEvent,
} from '@dnd-kit/core';
import {
  SortableContext,
  arrayMove,
  sortableKeyboardCoordinates,
  verticalListSortingStrategy,
} from '@dnd-kit/sortable';
import { useUtilityPipelineStore } from '../../stores/utilityPipelineStore';
import { useSnippetsStore } from '../../stores/snippetsStore';
import { useUIStore } from '../../stores/uiStore';
import { buildPipelineJs } from '../../../shared/utilityPipelineJs';
import '../../i18n/clipboardChainsCatalog';
import { getAdapter } from '../../../shared/utilities/registry';
import '../../i18n/pipelineJsCatalog';
import { useExecutionHistoryStore } from '../../stores/executionHistoryStore';
import { useAnnounce } from '../../hooks/useAnnounce';
import { heldStepId, useUtilityPipelineRun } from '../../hooks/useUtilityPipelineRun';
import { useEntitlement } from '../../hooks/useEntitlement';
import { useTelemetry } from '../../hooks/useTelemetry';
import {
  PIPELINE_MAX_STEPS,
  createBlankStep,
  type PipelineResumeState,
  type PipelineRunOutcome,
  type PipelineStepV1,
  type UtilityPipelineV1,
} from '../../../shared/utilityPipeline';
import { bucketCapsuleSize, utf8ByteLength } from '../../../shared/runCapsule';
import { getBundledAppInfo } from '../../../shared/appInfo';
import { UTILITY_ADAPTER_IDS, type UtilityAdapterId } from '../../../shared/utilities/types';
import {
  instantiatePipelineTemplate,
  type PipelineTemplate,
} from '../../../shared/utilityPipelineTemplates';
import { trackUtilityPipelineExecuted } from '../../hooks/utilityPipelineTelemetry';
import { buildPipelineCapsule } from '../../runtime/pipelineCapsule';
import { UtilityPipelineStepRow } from './UtilityPipelineStepRow';
import { PipelineTemplateGallery } from './PipelineTemplateGallery';
import { UtilityPipelineLibrarySidebar } from './UtilityPipelineLibrarySidebar';
import { UtilityPipelineResults } from './UtilityPipelineResults';
import { Glyph } from '../ui/Glyph';
import { pushUpsellNotice } from '../../utils/upsellNotice';
import { appPlatform } from '../../utils/appPlatform';
import { CommandBarSlot, CommandBarVerb } from '../Chrome/CommandBarSlot';
import '../ui/pipelineRun.css';
import { DEVELOPER_UTILITY_CATALOG } from '../../data/developerUtilityCatalog';

const DEFAULT_FIRST_STEP_UTILITY: UtilityAdapterId = 'json-format';

type CapsuleRunSnapshot = {
  pipelineId: string;
  pipelineName: string;
  steps: PipelineStepV1[];
  input: string;
  outcome: PipelineRunOutcome;
};

const AUTO_BAKE_DEBOUNCE_MS = 400;

function clonePipelineSteps(steps: readonly PipelineStepV1[]): PipelineStepV1[] {
  return steps.map(step => ({
    ...step,
    options: { ...step.options },
  }));
}

function sameStepExecution(a: PipelineStepV1 | undefined, b: PipelineStepV1 | undefined): boolean {
  if (!a || !b) return false;
  if (a.id !== b.id || a.utilityId !== b.utilityId || Boolean(a.disabled) !== Boolean(b.disabled)) {
    return false;
  }
  const aKeys = Object.keys(a.options);
  const bKeys = Object.keys(b.options);
  if (aKeys.length !== bKeys.length) return false;
  return aKeys.every(
    (key) =>
      Object.prototype.hasOwnProperty.call(b.options, key) &&
      JSON.stringify(a.options[key]) === JSON.stringify(b.options[key])
  );
}

export function UtilityPipelinePanel() {
  const entitled = useEntitlement('DEV_UTILITIES');
  // The columns follow the panel's width: the tool list beside it can take 300px.
  return (
    <div className="utility-pipeline-root">
      <UtilityPipelinePanelUnlocked stepLimit={entitled ? Infinity : FREE_TIER_LIMITS.pipelineSteps} />
    </div>
  );
}

/** `stepLimit`: Free's slice runs only the first steps; the rest show dimmed behind a PRO chip. */
function UtilityPipelinePanelUnlocked({ stepLimit }: { stepLimit: number }) {
  const { t } = useTranslation();
  const announce = useAnnounce();
  const { track } = useTelemetry();
  // accessibility pass — register a keyboard sensor so steps can be reordered with
  // the keyboard (focus the grip, Space to lift, Arrow Up/Down to move, Space
  // to drop, Esc to cancel), not just with a pointer drag.
  const sensors = useSensors(
    useSensor(PointerSensor),
    useSensor(KeyboardSensor, { coordinateGetter: sortableKeyboardCoordinates })
  );
  const pipelines = useUtilityPipelineStore(state => state.pipelines);
  const activePipelineId = useUtilityPipelineStore(state => state.activePipelineId);
  const isExecuting = useUtilityPipelineStore(state => state.isExecutingActive);
  const inputsByPipelineId = useUtilityPipelineStore(state => state.inputsByPipelineId);

  const activePipeline: UtilityPipelineV1 | undefined = useMemo(
    () => pipelines.find(p => p.id === activePipelineId),
    [pipelines, activePipelineId]
  );
  const activeInput = activePipelineId ? (inputsByPipelineId[activePipelineId] ?? '') : '';
  const pendingRunPipelineId = useUtilityPipelineStore(state => state.pendingRunPipelineId);

  const { state: runState, run, reset: resetRun } = useUtilityPipelineRun();
  const [capsuleRunSnapshot, setCapsuleRunSnapshot] = useState<CapsuleRunSnapshot | null>(null);

  // Reset run state when active pipeline changes so we don't render
  // step results against a different pipeline's step rows.
  useEffect(() => {
    executeSeqRef.current += 1;
    inFlightKindRef.current = null;
    pausedOriginRef.current = null;
    lastRunRef.current = { steps: null, input: null };
    useUtilityPipelineStore.getState().setIsExecutingActive(false);
    resetRun();
  }, [activePipelineId, resetRun]);

  useEffect(
    () => () => {
      executeSeqRef.current += 1;
      inFlightKindRef.current = null;
      useUtilityPipelineStore.getState().setIsExecutingActive(false);
    },
    []
  );

  // Instantiate a gallery template into a fresh
  // pipeline, select it, seed the sample input, and record the
  // adoption event. Ids are minted here (the shared catalog
  // stays free of crypto), one per step.
  const handleUseTemplate = useCallback(
    (template: PipelineTemplate) => {
      const pipelineId = crypto.randomUUID();
      const stepIds = template.steps.map(() => crypto.randomUUID());
      const pipeline = instantiatePipelineTemplate(template, {
        pipelineId,
        stepIds,
        name: t(template.nameKey),
      });
      const store = useUtilityPipelineStore.getState();
      store.createPipeline(pipeline);
      store.setActivePipeline(pipeline.id);
      if (template.sampleInput.length > 0) {
        store.setPipelineInput(pipeline.id, template.sampleInput);
      }
      track('utility.pipeline_template_used', {
        templateId: template.id,
      });
    },
    [t, track]
  );

  const handleStepsPatch = useCallback(
    (nextSteps: PipelineStepV1[]) => {
      if (!activePipeline) return;
      useUtilityPipelineStore.getState().updatePipeline(activePipeline.id, { steps: nextSteps });
    },
    [activePipeline]
  );

  const handleAddStep = useCallback(() => {
    if (!activePipeline) return;
    if (activePipeline.steps.length >= PIPELINE_MAX_STEPS) {
      useUIStore.getState().pushStatusNotice({
        tone: 'warning',
        messageKey: 'utilityPipeline.editor.maxStepsReached',
        values: { max: PIPELINE_MAX_STEPS },
      });
      return;
    }
    const newStep = createBlankStep({
      id: crypto.randomUUID(),
      utilityId:
        activePipeline.steps.length === 0
          ? DEFAULT_FIRST_STEP_UTILITY
          : (UTILITY_ADAPTER_IDS[0] ?? 'json-format'),
    });
    handleStepsPatch([...activePipeline.steps, newStep]);
  }, [activePipeline, handleStepsPatch]);

  const handleStepUtilityChange = useCallback(
    (stepId: string, utilityId: UtilityAdapterId) => {
      if (!activePipeline) return;
      const next = activePipeline.steps.map(step =>
        step.id === stepId ? { ...step, utilityId, options: createBlankStep({ id: step.id, utilityId }).options } : step
      );
      handleStepsPatch(next);
    },
    [activePipeline, handleStepsPatch]
  );

  const handleStepOptionsChange = useCallback(
    (stepId: string, nextOptions: Record<string, unknown>) => {
      if (!activePipeline) return;
      const next = activePipeline.steps.map(step =>
        step.id === stepId ? { ...step, options: nextOptions } : step
      );
      handleStepsPatch(next);
    },
    [activePipeline, handleStepsPatch]
  );

  const handleStepDelete = useCallback(
    (stepId: string) => {
      if (!activePipeline) return;
      const next = activePipeline.steps.filter(step => step.id !== stepId);
      handleStepsPatch(next);
    },
    [activePipeline, handleStepsPatch]
  );

  const handleDragEnd = useCallback(
    (event: DragEndEvent) => {
      if (!activePipeline) return;
      const { active, over } = event;
      if (!over || active.id === over.id) return;
      const oldIndex = activePipeline.steps.findIndex(s => s.id === active.id);
      const newIndex = activePipeline.steps.findIndex(s => s.id === over.id);
      if (oldIndex === -1 || newIndex === -1) return;
      handleStepsPatch(arrayMove(activePipeline.steps, oldIndex, newIndex));
    },
    [activePipeline, handleStepsPatch]
  );

  const handleInputChange = useCallback(
    (event: ChangeEvent<HTMLTextAreaElement>) => {
      if (!activePipeline) return;
      useUtilityPipelineStore.getState().setPipelineInput(activePipeline.id, event.target.value);
    },
    [activePipeline]
  );

  // The last input and steps a run started from, so auto-bake repeats neither while mounted.
  const lastRunRef = useRef<{ steps: PipelineStepV1[] | null; input: string | null }>({ steps: null, input: null });
  const executeSeqRef = useRef(0);
  const inFlightKindRef = useRef<'manual' | 'auto' | null>(null);
  const pausedOriginRef = useRef<{
    pipelineId: string;
    input: string;
    steps: PipelineStepV1[];
  } | null>(null);

  // `steps` may differ from the saved ones when Continue runs past a breakpoint.
  const execute = useCallback(
    async (
      manual: boolean,
      steps = activePipeline?.steps ?? [],
      resume?: PipelineResumeState
    ) => {
      if (!activePipeline) return;
      if (steps.length === 0) return;
      if (
        useUtilityPipelineStore.getState().isExecutingActive &&
        inFlightKindRef.current !== 'auto'
      ) {
        return;
      }
      const ranSteps = steps.slice(0, stepLimit);
      if (ranSteps.every((step) => step.disabled === true)) {
        executeSeqRef.current += 1;
        inFlightKindRef.current = null;
        pausedOriginRef.current = null;
        lastRunRef.current = { steps: null, input: null };
        useUtilityPipelineStore.getState().setIsExecutingActive(false);
        resetRun();
        return;
      }
      executeSeqRef.current += 1;
      const seq = executeSeqRef.current;
      inFlightKindRef.current = manual ? 'manual' : 'auto';
      useUtilityPipelineStore.getState().setIsExecutingActive(true);
      lastRunRef.current = { steps: activePipeline.steps, input: activeInput };
      const runInput = activeInput;
      const runPipelineId = activePipeline.id;
      const runPipelineName = activePipeline.name;
      setCapsuleRunSnapshot(null);
      try {
        const outcome = await run({ ...activePipeline, steps: ranSteps }, runInput, resume);
        if (seq !== executeSeqRef.current) return;
        if (outcome) {
          if (manual) {
            trackUtilityPipelineExecuted(outcome);
            // accessibility pass — announce the run result to screen readers; the
            // streaming result table conveys it to sighted users only.
            const okCount = outcome.results.filter((result) => result.status === 'ok').length;
            announce(
              t('utilityPipeline.run.announce', {
                ok: okCount,
                count: outcome.results.length,
              })
            );
          }
          // A paused run remembers its prefix so Continue need not re-run prior generators.
          if (outcome.results.some((result) => result.status === 'paused')) {
            pausedOriginRef.current = {
              pipelineId: runPipelineId,
              input: runInput,
              steps: clonePipelineSteps(ranSteps),
            };
          } else {
            pausedOriginRef.current = null;
            setCapsuleRunSnapshot({
              pipelineId: runPipelineId,
              pipelineName: runPipelineName,
              // The recipe a capsule records is what ran.
              steps: clonePipelineSteps(ranSteps.filter((step) => step.disabled !== true)),
              input: runInput,
              outcome: { ...outcome, results: outcome.results.filter((result) => result.status !== 'disabled') },
            });
          }
        } else {
          pausedOriginRef.current = null;
          lastRunRef.current = { steps: null, input: null };
        }
      } finally {
        if (seq === executeSeqRef.current) {
          inFlightKindRef.current = null;
          useUtilityPipelineStore.getState().setIsExecutingActive(false);
        }
      }
    },
    [activePipeline, activeInput, run, resetRun, t, announce, stepLimit]
  );

  const handleRun = useCallback(() => execute(true), [execute]);

  const autoBake = activePipeline?.autoBake === true;
  const activeSteps = activePipeline?.steps;
  useEffect(() => {
    if (!autoBake || !activeSteps) return;
    if (isExecuting && inFlightKindRef.current !== 'auto') return;
    if (lastRunRef.current.steps === activeSteps && lastRunRef.current.input === activeInput) return;
    // New input or edited steps supersede a hung auto-bake worker immediately.
    if (inFlightKindRef.current === 'auto') {
      executeSeqRef.current += 1;
      inFlightKindRef.current = null;
      pausedOriginRef.current = null;
      lastRunRef.current = { steps: null, input: null };
      resetRun();
      useUtilityPipelineStore.getState().setIsExecutingActive(false);
    }
    if (activeInput === '') {
      lastRunRef.current = { steps: activeSteps, input: activeInput };
      pausedOriginRef.current = null;
      resetRun();
      return;
    }
    const timer = setTimeout(() => void execute(false), AUTO_BAKE_DEBOUNCE_MS);
    return () => clearTimeout(timer);
  }, [autoBake, isExecuting, activeSteps, activeInput, execute, resetRun]);

  // A Send asks for one run once this pipeline is the one on screen. Deferred, so a
  // StrictMode remount, which aborts the run it started, cancels it with the request still pending.
  useEffect(() => {
    if (pendingRunPipelineId === null || pendingRunPipelineId !== activePipelineId || isExecuting) return;
    const timer = setTimeout(() => {
      useUtilityPipelineStore.getState().setPendingRunPipelineId(null);
      void execute(true);
    }, 0);
    return () => clearTimeout(timer);
  }, [pendingRunPipelineId, activePipelineId, isExecuting, execute]);

  const handleToggleControl = useCallback(
    (stepId: string, control: 'disabled' | 'breakpoint') => {
      if (!activePipeline) return;
      handleStepsPatch(
        activePipeline.steps.map((step) => {
          if (step.id !== stepId) return step;
          const { [control]: current, ...rest } = step;
          return current ? rest : { ...rest, [control]: true };
        })
      );
    },
    [activePipeline, handleStepsPatch]
  );

  const handleToggleAutoBake = useCallback(() => {
    if (!activePipeline) return;
    if (activePipeline.autoBake && inFlightKindRef.current === 'auto') {
      executeSeqRef.current += 1;
      inFlightKindRef.current = null;
      pausedOriginRef.current = null;
      lastRunRef.current = { steps: null, input: null };
      resetRun();
      useUtilityPipelineStore.getState().setIsExecutingActive(false);
    }
    useUtilityPipelineStore
      .getState()
      .updatePipeline(activePipeline.id, { autoBake: activePipeline.autoBake ? undefined : true });
  }, [activePipeline, resetRun]);

  const handleContinue = useCallback(
    (stepId: string) => {
      if (!activePipeline) return;
      const plannedSteps = activePipeline.steps.slice(0, stepLimit);
      const index = plannedSteps.findIndex((step) => step.id === stepId);
      if (index < 0) return;
      const origin = pausedOriginRef.current;
      const heldResult = index >= 0 ? runState.stepResults[index] : undefined;
      const heldOutput = heldResult?.output;
      const canResumeFromSaved =
        index >= 0 &&
        runState.phase === 'settled' &&
        origin !== null &&
        origin.pipelineId === activePipeline.id &&
        origin.input === activeInput &&
        heldResult?.stepId === stepId &&
        heldResult.status === 'ok' &&
        typeof heldOutput === 'string' &&
        plannedSteps
          .slice(0, index + 1)
          .every(
            (step, pos) =>
              sameStepExecution(origin.steps[pos], step) &&
              runState.stepResults[pos]?.stepId === step.id
          );
      const continuedSteps = activePipeline.steps.map((step, position) => {
        if (position > index) return step;
        const rest = { ...step };
        delete rest.breakpoint;
        return rest;
      });
      void execute(
        true,
        continuedSteps,
        canResumeFromSaved && typeof heldOutput === 'string'
          ? {
              prefixResults: runState.stepResults.slice(0, index + 1),
              chainedInput: heldOutput,
            }
          : undefined
      );
    },
    [activePipeline, activeInput, execute, runState, stepLimit]
  );

  // An imported recipe can name a source but arrives without the input it describes.
  const sourceTool = activeInput ? DEVELOPER_UTILITY_CATALOG.find((tool) => tool.id === activePipeline?.sourceToolId) : undefined;

  // While a breakpoint holds the run, the bar's verb resumes it.
  const heldAt = heldStepId(runState);

  const handleSendOutput = useCallback(
    (afterStepId: string, utilityId: UtilityAdapterId) => {
      if (!activePipeline) return;
      // Past the plan's limit the new step would never run.
      if (activePipeline.steps.length >= stepLimit) {
        pushUpsellNotice({
          messageKey: 'upsell.freeCeilingReached',
          featureLabel: t('upsell.feature.utilityWorkflows'),
        });
        return;
      }
      if (activePipeline.steps.length >= PIPELINE_MAX_STEPS) {
        useUIStore.getState().pushStatusNotice({
          tone: 'warning',
          messageKey: 'utilityPipeline.editor.maxStepsReached',
          values: { max: PIPELINE_MAX_STEPS },
        });
        return;
      }
      const next = activePipeline.steps.slice();
      // Results outlive edits, so the step that made this output may be gone.
      const source = next.findIndex((step) => step.id === afterStepId);
      next.splice(source === -1 ? next.length : source + 1, 0, createBlankStep({ id: crypto.randomUUID(), utilityId }));
      handleStepsPatch(next);
      useUtilityPipelineStore.getState().setPendingRunPipelineId(activePipeline.id);
    },
    [activePipeline, handleStepsPatch, stepLimit, t]
  );

  // The snippet holds the steps this plan runs, and never the input.
  const handleEject = useCallback(() => {
    if (!activePipeline) return;
    const steps = activePipeline.steps.slice(0, stepLimit);
    const planned = steps.filter((step) => step.disabled !== true);
    const id = useSnippetsStore.getState().addSnippet({
      language: 'javascript',
      label: activePipeline.name.trim() || t('utilityPipeline.list.renamePlaceholder'),
      description: t('utilityPipeline.eject.description'),
      code: buildPipelineJs(planned, {
        input: t('utilityPipeline.eject.input'),
        title: (utilityId) => t(getAdapter(utilityId)?.titleKey ?? utilityId),
        skipped: (title) => t('utilityPipeline.eject.skipped', { title }),
      }),
    });
    if (id === null) return;
    useUIStore.getState().pushStatusNotice(
      steps.length < activePipeline.steps.length
        ? { tone: 'success', messageKey: 'utilityPipeline.eject.savedFirst', values: { steps: planned.length } }
        : { tone: 'success', messageKey: 'utilityPipeline.eject.saved' }
    );
  }, [activePipeline, stepLimit, t]);

  // EXPLICIT "Save run as capsule". This is deliberately NOT
  // wired into `handleRun`: a pipeline run only lands in the in-memory
  // execution-history ring (and thus the Pro browse overlay +
  // comparator) when the user asks for it. Keep a snapshot of the exact
  // run inputs so edits made after settle cannot pair a stale outcome with
  // the current recipe/input.
  const everyStepOff = activePipeline?.steps.every((step) => step.disabled === true) === true;

  const canSaveCapsule =
    runState.phase === 'settled' &&
    capsuleRunSnapshot !== null &&
    capsuleRunSnapshot.pipelineId === activePipelineId &&
    !isExecuting;

  const handleSaveCapsule = useCallback(async () => {
    if (
      runState.phase !== 'settled' ||
      capsuleRunSnapshot === null ||
      capsuleRunSnapshot.pipelineId !== activePipelineId
    ) {
      return;
    }
    const appInfo = getBundledAppInfo();
    const platform = appPlatform();
    let capsule;
    try {
      capsule = await buildPipelineCapsule({
        appVersion: appInfo.version,
        pipelineName: capsuleRunSnapshot.pipelineName,
        steps: capsuleRunSnapshot.steps,
        input: capsuleRunSnapshot.input,
        outcome: capsuleRunSnapshot.outcome,
        platform,
      });
    } catch {
      capsule = undefined;
    }
    if (capsule === undefined) {
      // The capsule build (pure Web Crypto + UUID) failed. Record nothing —
      // a capsule-less entry never surfaces in the Pro browse anyway — and
      // tell the user the save did not happen, rather than a misleading
      // "saved" toast on an entry that does not exist.
      useUIStore.getState().pushStatusNotice({
        tone: 'error',
        messageKey: 'pipeline.capsule.saveFailed',
      });
      return;
    }
    useExecutionHistoryStore.getState().record({
      language: 'pipeline',
      status: capsuleRunSnapshot.outcome.status === 'all-ok' ? 'ok' : 'error',
      durationMs: capsuleRunSnapshot.outcome.durationMs,
      lastCapsule: capsule,
    });
    track('capsule.exported', {
      trigger: 'pipeline-run',
      sizeBucket: bucketCapsuleSize(utf8ByteLength(JSON.stringify(capsule))),
    });
    useUIStore.getState().pushStatusNotice({
      tone: 'success',
      messageKey: 'pipeline.capsule.saved',
    });
    // One capsule per run: clear the snapshot so the button disables after a
    // successful save. Without this, re-clicking Save records a duplicate
    // capsule of the same run (each build mints a fresh capsuleId, and
    // `record` appends). A subsequent run installs a new snapshot and
    // re-enables the button; the build-failure path above returns early and
    // leaves the snapshot intact so the user can retry.
    setCapsuleRunSnapshot(null);
  }, [activePipelineId, capsuleRunSnapshot, runState.phase, track]);

  return (
    <div
      data-testid="utility-pipeline-panel"
      className="utility-pipeline-layout"
    >
      <UtilityPipelineLibrarySidebar />

      {/* CENTER — editor */}
      <section data-testid="utility-pipeline-editor" className="utility-pipeline-editor flex min-h-0 flex-col gap-2">
        {!activePipeline ? (
          <div className="flex h-full min-h-0 flex-col gap-3 overflow-y-auto">
            <div className="flex flex-col gap-1">
              <div className="text-body font-medium">{t('utilityPipeline.empty.title')}</div>
              <div className="text-body-sm text-muted">{t('utilityPipeline.empty.body')}</div>
            </div>
            {/* Starter gallery so a blank pipeline panel
                is discoverable now the engine ships 15 adapters. */}
            <PipelineTemplateGallery onUseTemplate={handleUseTemplate} />
          </div>
        ) : (
          <>
            <header className="flex flex-wrap items-center gap-2">
              <span className="text-caption font-bold uppercase tracking-[0.12em] text-muted">
                {t('utilityPipeline.editor.stepsLabel')}
              </span>
              <button
                type="button"
                onClick={handleAddStep}
                disabled={activePipeline.steps.length >= PIPELINE_MAX_STEPS}
                data-testid="utility-pipeline-editor-add-step"
                className="focus-ring ml-auto inline-flex h-7 items-center gap-1 whitespace-nowrap rounded-md border border-border/60 bg-surface/40 px-2 text-caption font-medium text-muted hover:border-border-strong hover:bg-background hover:text-foreground disabled:cursor-not-allowed disabled:opacity-40"
              >
                <Plus size={11} aria-hidden="true" />
                <span>{t('utilityPipeline.editor.addStep')}</span>
              </button>
              <button
                type="button"
                onClick={handleEject}
                disabled={activePipeline.steps.length === 0 || everyStepOff}
                data-testid="utility-pipeline-editor-eject"
                className="focus-ring inline-flex h-7 items-center gap-1 rounded-md border border-border/60 bg-surface/40 px-2 text-caption font-medium text-muted hover:border-border-strong hover:bg-background hover:text-foreground disabled:cursor-not-allowed disabled:opacity-40"
              >
                <Code2 size={11} aria-hidden="true" />
                <span>{t('utilityPipeline.editor.eject')}</span>
              </button>
              <label className="inline-flex h-7 items-center gap-1.5 whitespace-nowrap text-caption font-medium text-muted">
                <input
                  type="checkbox"
                  checked={activePipeline.autoBake === true}
                  onChange={handleToggleAutoBake}
                  data-testid="utility-pipeline-auto-bake"
                />
                {t('utilityPipeline.editor.autoBake')}
              </label>
              <CommandBarSlot slot="verb">
                <CommandBarVerb
                  label={
                    heldAt
                      ? t('utilityPipeline.result.continue')
                      : runState.phase === 'running'
                        ? t('utilityPipeline.editor.running')
                        : t('utilityPipeline.editor.run')
                  }
                  icon={heldAt ? <Glyph name="continue" size={12} /> : <PlayCircle size={12} />}
                  onClick={heldAt ? () => handleContinue(heldAt) : handleRun}
                  disabled={
                    isExecuting ||
                    activePipeline.steps.length === 0 ||
                    everyStepOff ||
                    runState.phase === 'running'
                  }
                  running={runState.phase === 'running'}
                  ariaLabel={heldAt ? t('utilityPipeline.result.continue') : t('utilityPipeline.editor.run')}
                  testId="utility-pipeline-editor-run"
                  data={{ 'data-verb': heldAt ? 'continue' : 'run' }}
                  {...(heldAt
                    ? {
                        menu: {
                          label: t('actionPill.moreRunOptions'),
                          testId: 'utility-pipeline-editor-run-menu',
                          listTestId: 'utility-pipeline-editor-run-menu-list',
                          disabled: isExecuting || everyStepOff,
                          items: [
                            {
                              id: 'run-from-start',
                              label: t('utilityPipeline.editor.runFromStart'),
                              icon: <PlayCircle size={13} aria-hidden="true" />,
                              testId: 'utility-pipeline-editor-run-from-start',
                              onSelect: handleRun,
                            },
                          ],
                        },
                      }
                    : {})}
                />
              </CommandBarSlot>
            </header>

            {activePipeline.steps.length === 0 ? (
              <div className="rounded border border-dashed border-border/60 p-4 text-center text-body-sm text-muted">
                {t('utilityPipeline.editor.emptyPipeline')}
              </div>
            ) : (
              <DndContext
                sensors={sensors}
                collisionDetection={closestCenter}
                onDragEnd={handleDragEnd}
              >
                <SortableContext
                  items={activePipeline.steps.map(step => step.id)}
                  strategy={verticalListSortingStrategy}
                >
                  <div className="grid gap-2">
                    {activePipeline.steps.map((step, index) => {
                      const beyond = index >= stepLimit;
                      return (
                        <div key={step.id} className={beyond ? 'opacity-60' : undefined} data-testid={beyond ? 'utility-pipeline-step-beyond' : undefined}>
                          {index === stepLimit ? (
                            <div className="mb-2 text-caption text-fg-muted" data-testid="utility-pipeline-free-slice">
                              <ProChip>{t('utilityPipeline.freeSlice', { count: stepLimit })}</ProChip>
                            </div>
                          ) : null}
                          <UtilityPipelineStepRow
                            step={step}
                            index={index}
                            onUtilityChange={handleStepUtilityChange}
                            onOptionsChange={handleStepOptionsChange}
                            onDelete={handleStepDelete}
                            onToggleControl={handleToggleControl}
                          />
                        </div>
                      );
                    })}
                  </div>
                </SortableContext>
              </DndContext>
            )}

            <div className="utility-pipeline-input flex flex-col gap-1">
              <span className="text-caption font-bold uppercase tracking-[0.12em] text-muted">
                {t('utilityPipeline.editor.inputLabel')}
                {sourceTool ? (
                  <span data-testid="utility-pipeline-input-source" className="ml-2 font-medium normal-case tracking-normal text-fg-subtle">
                    {t('utilityPipeline.editor.inputFrom', { tool: t(sourceTool.titleKey) })}
                  </span>
                ) : null}
              </span>
              <textarea
                value={activeInput}
                onChange={handleInputChange}
                spellCheck={false}
                data-testid="utility-pipeline-editor-input"
                placeholder={t('utilityPipeline.editor.inputPlaceholder')}
                rows={6}
                className="utility-pipeline-input-field rounded border border-border/60 bg-background px-2 py-1 font-mono text-caption"
              />
            </div>
          </>
        )}
      </section>

      <UtilityPipelineResults
        runState={runState}
        canSaveCapsule={canSaveCapsule}
        onSaveCapsule={handleSaveCapsule}
        onSendOutput={handleSendOutput}
        onContinue={handleContinue}
      />
    </div>
  );
}
