import type { VerifiedProvenanceBundleSummary } from "./documentProvenanceBundle";

export type DocumentProvenanceBundleState =
  | { readonly status: "idle" }
  | { readonly status: "exporting"; readonly runId: number }
  | {
      readonly status: "exported";
      readonly fileName: string;
      readonly report: VerifiedProvenanceBundleSummary;
    }
  | {
      readonly status: "verifying";
      readonly runId: number;
      readonly fileName: string;
    }
  | {
      readonly status: "verified";
      readonly fileName: string;
      readonly report: VerifiedProvenanceBundleSummary;
    }
  | {
      readonly status: "verified_unpinned";
      readonly fileName: string;
      readonly report: VerifiedProvenanceBundleSummary;
    }
  | {
      readonly status: "error";
      readonly action: "export" | "verify";
      readonly message: string;
    };

export type DocumentProvenanceBundleEvent =
  | { readonly type: "reset" }
  | { readonly type: "start_export"; readonly runId: number }
  | {
      readonly type: "export_succeeded";
      readonly runId: number;
      readonly fileName: string;
      readonly report: VerifiedProvenanceBundleSummary;
    }
  | {
      readonly type: "export_failed";
      readonly runId: number;
      readonly message: string;
    }
  | {
      readonly type: "start_verify";
      readonly runId: number;
      readonly fileName: string;
    }
  | {
      readonly type: "verify_succeeded";
      readonly runId: number;
      readonly fileName: string;
      readonly report: VerifiedProvenanceBundleSummary;
    }
  | {
      readonly type: "verify_failed";
      readonly runId: number;
      readonly message: string;
    }
  | {
      readonly type: "fail_immediately";
      readonly action: "export" | "verify";
      readonly message: string;
    };

export const IDLE_DOCUMENT_PROVENANCE_BUNDLE: DocumentProvenanceBundleState = {
  status: "idle",
};

function assertNever(value: never): never {
  throw new Error(`Unhandled provenance bundle event: ${String(value)}`);
}

/**
 * Pure state transition for `.tlproof` v1 export and offline verification.
 * Completion events carry the originating `runId` so stale async callbacks
 * from cancelled or superseded operations can never overwrite newer state.
 */
export function transitionDocumentProvenanceBundle(
  state: DocumentProvenanceBundleState,
  event: DocumentProvenanceBundleEvent,
): DocumentProvenanceBundleState {
  switch (event.type) {
    case "reset":
      return IDLE_DOCUMENT_PROVENANCE_BUNDLE;
    case "start_export":
      return { runId: event.runId, status: "exporting" };
    case "export_succeeded":
      if (state.status !== "exporting" || state.runId !== event.runId) {
        return state;
      }
      return {
        fileName: event.fileName,
        report: event.report,
        status: "exported",
      };
    case "export_failed":
      if (state.status !== "exporting" || state.runId !== event.runId) {
        return state;
      }
      return {
        action: "export",
        message: event.message,
        status: "error",
      };
    case "start_verify":
      return {
        fileName: event.fileName,
        runId: event.runId,
        status: "verifying",
      };
    case "verify_succeeded":
      if (state.status !== "verifying" || state.runId !== event.runId) {
        return state;
      }
      return {
        fileName: event.fileName,
        report: event.report,
        status: event.report.status,
      };
    case "verify_failed":
      if (state.status !== "verifying" || state.runId !== event.runId) {
        return state;
      }
      return {
        action: "verify",
        message: event.message,
        status: "error",
      };
    case "fail_immediately":
      return {
        action: event.action,
        message: event.message,
        status: "error",
      };
    default:
      return assertNever(event);
  }
}
