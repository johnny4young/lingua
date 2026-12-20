/**
 * `useUtilityPipelineRun` hook.
 *
 * State machine `{idle | running | settled}` over the pipeline
 * runner. Components subscribe to the streaming step results array
 * and the aggregate outcome.
 *
 * Lives as its own hook (not inlined in `<UtilityPipelinePanel>`) so
 * future surfaces (e.g. a "Run this pipeline against the current
 * editor selection" command) can reuse it.
 */

import { useCallback, useEffect, useRef, useState } from 'react';
import {
  normalizeResumePrefix,
  resolveValidResume,
  type PipelineResumeState,
  type PipelineRunOutcome,
  type PipelineStepResult,
  type UtilityPipelineV1,
} from '../../shared/utilityPipeline';
import { runUtilityPipeline } from '../runtime/utilityPipelineRunner';

type PipelineRunPhase = 'idle' | 'running' | 'settled';

export interface PipelineRunState {
  phase: PipelineRunPhase;
  /** Streamed per-step results so far. Mirrored to `outcome.results` on settle. */
  stepResults: PipelineStepResult[];
  /** Aggregate outcome — null until `phase === 'settled'`. */
  outcome: PipelineRunOutcome | null;
}

/** The step that ran with a breakpoint: only it carries the input it received. */
export function breakpointStepId(results: readonly PipelineStepResult[]): string | undefined {
  return results.find((result) => typeof result.input === 'string')?.stepId;
}

/** The breakpoint a settled run holds at; Continue resumes past it. */
export function heldStepId(state: PipelineRunState): string | undefined {
  if (state.phase !== 'settled' || !state.stepResults.some((result) => result.status === 'paused')) return undefined;
  return breakpointStepId(state.stepResults);
}

export interface UseUtilityPipelineRunResult {
  state: PipelineRunState;
  run: (
    pipeline: UtilityPipelineV1,
    input: string,
    resume?: PipelineResumeState
  ) => Promise<PipelineRunOutcome | null>;
  reset: () => void;
}

export function useUtilityPipelineRun(): UseUtilityPipelineRunResult {
  const [state, setState] = useState<PipelineRunState>({
    phase: 'idle',
    stepResults: [],
    outcome: null,
  });
  // Run id guards against concurrent runs: a stale streaming result
  // from a previous run never overwrites the active state.
  const runIdRef = useRef(0);
  const abortRef = useRef<AbortController | null>(null);

  const run = useCallback(
    async (pipeline: UtilityPipelineV1, input: string, resume?: PipelineResumeState) => {
      runIdRef.current += 1;
      const runId = runIdRef.current;
      abortRef.current?.abort();
      const controller = new AbortController();
      abortRef.current = controller;
      const validResume = resolveValidResume(pipeline.steps.length, resume);
      const streamed: PipelineStepResult[] = validResume
        ? normalizeResumePrefix(validResume.prefixResults)
        : [];
      setState({ phase: 'running', stepResults: streamed.slice(), outcome: null });
      try {
        const outcome = await runUtilityPipeline({
          pipeline,
          input,
          ...(validResume ? { resume: validResume } : {}),
          signal: controller.signal,
          onStepSettled: (result) => {
            if (runId !== runIdRef.current) return;
            streamed.push(result);
            setState((prev) => {
              if (prev.phase !== 'running') return prev;
              return { ...prev, stepResults: streamed.slice() };
            });
          },
        });
        if (runId !== runIdRef.current) return null;
        setState({
          phase: 'settled',
          stepResults: outcome.results,
          outcome,
        });
        return outcome;
      } catch {
        if (runId !== runIdRef.current) return null;
        setState({ phase: 'settled', stepResults: streamed.slice(), outcome: null });
        return null;
      }
    },
    []
  );

  const reset = useCallback(() => {
    runIdRef.current += 1;
    abortRef.current?.abort();
    setState({ phase: 'idle', stepResults: [], outcome: null });
  }, []);

  // A worker left running would hold its input and a core after the panel closes.
  useEffect(
    () => () => {
      runIdRef.current += 1;
      abortRef.current?.abort();
    },
    []
  );

  return { state, run, reset };
}
