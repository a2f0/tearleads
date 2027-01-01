import {
  createTraceRecorder,
  persistTrace,
  type TraceRecorder,
} from "./traceRecording";

/**
 * Shared vocabulary for projecting implementation runs onto the
 * NoBrickedDevice model. Scenario tests that drive the real client verifiers
 * record one step per abstract model action, with the outcome the verifier
 * produced; when NO_BRICK_TRACE_DIR is set the traces are written as JSON for
 * scripts/protocol/checkNoBrickProjection.ts, which generates a TLC trace-check module
 * per trace and fails on any sequence or outcome the model rejects.
 */

export type NoBrickOutcome = "accepted" | "refused";

/**
 * A served projection in the model's terms: the dependent head version, how
 * far its chain agrees with the honest one, the authority version its event
 * cites, whether the late signer signed it, and the authority version served
 * as current.
 */
export interface NoBrickProjection {
  readonly head: number;
  readonly honestPrefix: number;
  readonly cited: number;
  readonly late: boolean;
  readonly authority: number;
}

export type NoBrickTraceStep =
  | { readonly action: "DropAuthorityReference" }
  | { readonly action: "DeleteAuthority" }
  | { readonly action: "AdvanceAuthority" }
  | { readonly action: "RevokeLateSigner" }
  | { readonly action: "CommitDependent"; readonly late: boolean }
  | { readonly action: "SyncAuthority"; readonly device: string }
  | {
      readonly action: "HonestSync";
      readonly device: string;
      readonly observed: { readonly outcome: NoBrickOutcome };
    }
  | {
      readonly action: "Verify";
      readonly device: string;
      readonly projection: NoBrickProjection;
      readonly observed: { readonly outcome: NoBrickOutcome };
    };

interface NoBrickTrace {
  readonly model: "NoBrickedDevice";
  readonly scenario: string;
  /** Each device's initial dependent checkpoint: 1 holds the first head, 0 has no history. */
  readonly initialCheckpoints: Readonly<Record<string, 0 | 1>>;
  readonly steps: readonly NoBrickTraceStep[];
}

export type NoBrickTraceRecorder = TraceRecorder<NoBrickTrace>;

export function createNoBrickTraceRecorder(
  scenario: string,
  initialCheckpoints: Readonly<Record<string, 0 | 1>>,
): NoBrickTraceRecorder {
  return createTraceRecorder((steps) => ({
    model: "NoBrickedDevice",
    scenario,
    initialCheckpoints: { ...initialCheckpoints },
    steps,
  }));
}

export function persistNoBrickTrace(trace: NoBrickTrace): void {
  persistTrace("NO_BRICK_TRACE_DIR", trace);
}
