interface IdentityTransitionTraceLogger {
  readonly log: (message: string) => void;
}

type IdentityTransitionKind = "import" | "switch";

/** One change of the active identity, as its log lines name it. */
export interface TracedIdentityTransition {
  /** Counts the changes in this boot, and tells them apart. */
  readonly generationId: number;
  readonly kind: IdentityTransitionKind;
  readonly tearleads: IdentityTransitionTraceLogger;
}

type IdentityTransitionPhase =
  | "database-ready"
  | "database-wait-started"
  | "rollback-database-ready"
  | "rollback-started"
  | "runtime-prepared"
  | "session-persisted"
  | "started"
  | "target-loaded";

type IdentityTransitionRollback =
  "failed" | "not-needed" | "succeeded" | "superseded" | "unavailable";

/**
 * Content-free transition telemetry copied into System Monitor reports.
 * Fingerprints, database names, sessions, and free-form errors are deliberately
 * absent; the generation only correlates phases within the current app boot.
 */
export const IDENTITY_TRANSITION_TRACE_FRAGMENT =
  "identity transition generation=\\d+ kind=(?:import|switch) " +
  "(?:phase=(?:database-ready|database-wait-started|rollback-database-ready|rollback-started|runtime-prepared|session-persisted|started|target-loaded)|result=succeeded|result=failed rollback=(?:failed|not-needed|succeeded|superseded|unavailable))";

function logIdentityTransition(
  { generationId, kind, tearleads }: TracedIdentityTransition,
  event: string,
): void {
  tearleads.log(
    `identity transition generation=${generationId} kind=${kind} ${event}`,
  );
}

export function logIdentityTransitionPhase(
  transition: TracedIdentityTransition,
  phase: IdentityTransitionPhase,
): void {
  logIdentityTransition(transition, `phase=${phase}`);
}

export function logIdentityTransitionResult(
  transition: TracedIdentityTransition,
  result:
    | { readonly status: "succeeded" }
    | {
        readonly rollback: IdentityTransitionRollback;
        readonly status: "failed";
      },
): void {
  logIdentityTransition(
    transition,
    result.status === "succeeded"
      ? "result=succeeded"
      : `result=failed rollback=${result.rollback}`,
  );
}
