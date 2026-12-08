import {
  CoreLoroWindowKind,
  LoroIsolationEventKind,
  LoroIsolationStatus,
  LoroOrphanVerdictKind,
} from "@tearleads/core";
import { getRustSubsystemsClient } from "../../../shared/rustClient";

/**
 * The Loro read windows of one document scope (#3194), backed by
 * `tearleads-client`.
 */
export type LoroWindowKind = "read" | "history";

export interface LoroWindow {
  readonly counts: boolean;
  readonly documentId: string;
  readonly judge: string;
  readonly kind: LoroWindowKind;
  readonly lifetimeId: string;
  readonly updateIds: readonly string[];
}

export type OrphanVerdict =
  | { readonly kind: "count"; readonly updateId: string }
  | { readonly kind: "isolate"; readonly suspects: readonly string[] }
  | { readonly kind: "discard" };

export function loroWindowCounts(
  kind: LoroWindowKind,
  unsettledUpdates: number,
  lifetimeFailed: boolean,
): boolean {
  if (lifetimeFailed) return false;
  switch (kind) {
    case "read":
      return unsettledUpdates === 1;
    case "history":
      return false;
  }
}

export function loroWindowClearsAttempts(kind: LoroWindowKind): boolean {
  switch (kind) {
    case "read":
      return true;
    case "history":
      return false;
  }
}

export function loroWindowTakesScopeRow(kind: LoroWindowKind): boolean {
  switch (kind) {
    case "read":
      return true;
    case "history":
      return false;
  }
}

export function judgeOrphanWindow(
  window: LoroWindow,
  context: {
    readonly documentId: string;
    readonly endedFailed: boolean;
    readonly endedHidden: boolean;
    readonly judge: string;
  },
): OrphanVerdict {
  const response = getRustSubsystemsClient().judgeLoroOrphanWindow({
    contextDocumentId: context.documentId,
    contextEndedFailed: context.endedFailed,
    contextEndedHidden: context.endedHidden,
    contextJudge: context.judge,
    windowCounts: window.counts,
    windowDocumentId: window.documentId,
    windowJudge: window.judge,
    windowKind:
      window.kind === "read"
        ? CoreLoroWindowKind.READ
        : CoreLoroWindowKind.HISTORY,
    windowUpdateIds: [...window.updateIds],
  });
  switch (response.verdictKind) {
    case LoroOrphanVerdictKind.COUNT:
      return { kind: "count", updateId: response.updateId };
    case LoroOrphanVerdictKind.ISOLATE:
      return { kind: "isolate", suspects: [...response.suspects] };
    case LoroOrphanVerdictKind.DISCARD:
      return { kind: "discard" };
    default:
      throw new Error(
        `@tearleads/core returned unexpected LoroOrphanVerdictKind: ${String(response.verdictKind)}`,
      );
  }
}

export type LoroIsolation =
  | { readonly status: "free" }
  | {
      readonly status: "isolating";
      readonly documentId: string;
      readonly suspects: readonly string[];
    };

export type LoroIsolationEvent =
  | {
      readonly type: "orphanIsolated";
      readonly documentId: string;
      readonly suspects: readonly string[];
    }
  | {
      readonly type: "pageCommitted";
      readonly documentId: string;
      readonly passedUpdateIds: readonly string[];
      readonly pullCompleted: boolean;
    };

export const LORO_ISOLATION_FREE: LoroIsolation = { status: "free" };

export function transitionLoroIsolation(
  state: LoroIsolation,
  event: LoroIsolationEvent,
): LoroIsolation {
  const response = getRustSubsystemsClient().transitionLoroIsolation({
    currentDocumentId: state.status === "isolating" ? state.documentId : "",
    currentSuspects: state.status === "isolating" ? [...state.suspects] : [],
    eventDocumentId: event.documentId,
    eventKind:
      event.type === "orphanIsolated"
        ? LoroIsolationEventKind.ORPHAN_ISOLATED
        : LoroIsolationEventKind.PAGE_COMMITTED,
    eventUpdateIds:
      event.type === "orphanIsolated"
        ? [...event.suspects]
        : [...event.passedUpdateIds],
    pullCompleted: event.type === "pageCommitted" ? event.pullCompleted : false,
    status:
      state.status === "isolating"
        ? LoroIsolationStatus.ISOLATING
        : LoroIsolationStatus.FREE,
  });
  if (response.status === LoroIsolationStatus.ISOLATING) {
    return {
      documentId: response.documentId,
      status: "isolating",
      suspects: [...response.suspects],
    };
  }
  return LORO_ISOLATION_FREE;
}

export function loroIsolationPageLimit(
  state: LoroIsolation,
  documentId: string,
): 1 | undefined {
  return state.status === "isolating" && state.documentId === documentId
    ? 1
    : undefined;
}
