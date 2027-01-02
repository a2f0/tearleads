import {
  createTraceRecorder,
  persistTrace,
  type TraceRecorder,
} from "./traceRecording";

/**
 * Shared vocabulary for projecting implementation runs onto the
 * RestartProbeConvergence model. Scenario tests in the packages that own the
 * seams record one step per abstract model action; when
 * RESTART_PROBE_TRACE_DIR is set the recorded traces are written as JSON for
 * scripts/protocol/checkRestartProbeProjection.ts, which generates a TLC trace-check
 * module per trace and fails on any sequence the model rejects.
 */

type RestartProbeActionName =
  | "AbandonEventsConnect"
  | "AcknowledgeKnownContainers"
  | "BeginProbe"
  | "DeclareKnownContainers"
  | "DisconnectEvents"
  | "FinishProbe"
  | "InitializeOpenedPersistedDocument"
  | "MarkContainerTreeReady"
  | "OpenEventsSocket"
  | "RemoteBodyAdvance"
  | "RemoteSlotAdvance"
  | "ResumeEventsConnect"
  | "Restart";

interface RestartProbeTraceStep {
  readonly action: RestartProbeActionName;
  /** Parameter of the RemoteBodyAdvance/RemoteSlotAdvance actions. */
  readonly delivered?: boolean;
  /**
   * Implementation-projected state bits recorded after the step. The trace
   * check conjoins them onto the model action's primed state, so an
   * implementation decision that disagrees with the model rejects the trace.
   */
  readonly observed?: {
    readonly probeRequested?: boolean;
  };
}

interface RestartProbeTrace {
  readonly model: "RestartProbeConvergence";
  readonly scenario: string;
  readonly steps: readonly RestartProbeTraceStep[];
}

export type RestartProbeTraceRecorder = TraceRecorder<RestartProbeTrace>;

export function createRestartProbeTraceRecorder(
  scenario: string,
): RestartProbeTraceRecorder {
  return createTraceRecorder((steps) => ({
    model: "RestartProbeConvergence",
    scenario,
    steps,
  }));
}

export function persistRestartProbeTrace(trace: RestartProbeTrace): void {
  persistTrace("RESTART_PROBE_TRACE_DIR", trace);
}
