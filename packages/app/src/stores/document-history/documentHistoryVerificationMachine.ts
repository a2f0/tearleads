import { getRustSliceViewModelClient } from "@tearleads/app-domain/utils/rustViewModels";
import type {
  DocumentHistory,
  DocumentHistoryVerification,
  DocumentHistoryVerificationProgress,
  DocumentHistoryVerificationReport,
  DocumentHistoryVerificationUnavailable,
  DocumentHistoryVersion,
} from "@tearleads/client-sdk";
import {
  DocHistoryVerificationEffectKind,
  DocHistoryVerificationEventKind,
  DocHistoryVerificationResultKind,
  DocHistoryVerificationStatus,
} from "@tearleads/core";

/**
 * Why a check reached no verdict: the SDK's reasons, and `capture_outdated`
 * when the device's history gained edits after the capture on screen was
 * taken, so the verdict describes a history that is not the one shown.
 */
export type DocumentHistoryVerificationUnavailableReason =
  | DocumentHistoryVerificationUnavailable["reason"]
  | "capture_outdated";

type PlainUnavailableReason = Exclude<
  DocumentHistoryVerificationUnavailableReason,
  "epoch_key_unreachable"
>;

/**
 * Checking the capture on screen against the signed uploads the server
 * holds, tagged with the request that started it.
 */
export type DocumentHistoryVerificationState =
  | { readonly status: "idle" }
  | {
      readonly captureVersion: DocumentHistoryVersion;
      readonly progress: DocumentHistoryVerificationProgress | null;
      readonly run: number;
      readonly status: "checking";
    }
  | {
      readonly report: DocumentHistoryVerificationReport;
      readonly run: number;
      readonly status: "verified";
    }
  | {
      readonly report: DocumentHistoryVerificationReport;
      readonly run: number;
      readonly signed: DocumentHistory;
      readonly status: "mismatch";
    }
  | {
      readonly reason: PlainUnavailableReason;
      readonly run: number;
      readonly status: "unavailable";
    }
  | {
      /** The content-key epoch whose key this device cannot reach. */
      readonly contentKeyEpoch: number;
      readonly reason: "epoch_key_unreachable";
      readonly run: number;
      readonly status: "unavailable";
    }
  | {
      readonly message: string;
      readonly run: number;
      readonly status: "failed";
    };

export type DocumentHistoryVerificationEvent =
  | {
      /** The newest version of the capture the check is asked about. */
      readonly captureVersion: DocumentHistoryVersion;
      readonly run: number;
      readonly type: "requested";
    }
  | {
      readonly progress: DocumentHistoryVerificationProgress;
      readonly run: number;
      readonly type: "progressed";
    }
  | {
      /** Null when the database was not ready to read. */
      readonly result: DocumentHistoryVerification | null;
      readonly run: number;
      readonly type: "settled";
    }
  | {
      readonly message: string;
      readonly run: number;
      readonly type: "failed";
    }
  /** The capture was closed or replaced, or its reader went away. */
  | { readonly type: "capture-changed" };

/** Work the caller does on entering the state a transition returned. */
export type DocumentHistoryVerificationEffect =
  /** Stop the check `run` started; nobody is waiting for it. */
  | { readonly run: number; readonly type: "abort" }
  /** Close a signed replay no state holds any more. */
  | { readonly signed: DocumentHistory; readonly type: "close-signed" };

export interface DocumentHistoryVerificationStep {
  readonly effects: ReadonlyArray<DocumentHistoryVerificationEffect>;
  readonly state: DocumentHistoryVerificationState;
}

export const IDLE_DOCUMENT_HISTORY_VERIFICATION: DocumentHistoryVerificationState =
  { status: "idle" };

/**
 * The ranges a check verified, for the history on screen: each credits a run
 * of operations to the signed upload that first carried it.
 */
export function verifiedDocumentHistoryRanges(
  state: DocumentHistoryVerificationState,
  shown: "local" | "signed",
): DocumentHistoryVerificationReport["ranges"] | null {
  if (state.status === "verified") return state.report.ranges;
  return state.status === "mismatch" && shown === "signed"
    ? state.report.ranges
    : null;
}

const NO_EFFECTS: ReadonlyArray<DocumentHistoryVerificationEffect> = [];

interface EncodedVersionEntry {
  counter: number;
  peerId: string;
}

function toVersionEntries(
  version: DocumentHistoryVersion,
): EncodedVersionEntry[] {
  return version.map(({ counter, peerId }) => ({ counter, peerId }));
}

function encodeVerificationState(state: DocumentHistoryVerificationState): {
  currentCaptureVersion: EncodedVersionEntry[];
  currentContentKeyEpoch: number | undefined;
  currentMessage: string;
  currentReason: string;
  currentRun: number;
  status: DocHistoryVerificationStatus;
} {
  const base: {
    currentCaptureVersion: EncodedVersionEntry[];
    currentContentKeyEpoch: number | undefined;
    currentMessage: string;
    currentReason: string;
    currentRun: number;
  } = {
    currentCaptureVersion: [],
    currentContentKeyEpoch: undefined,
    currentMessage: "",
    currentReason: "",
    currentRun: 0,
  };
  switch (state.status) {
    case "idle":
      return { ...base, status: DocHistoryVerificationStatus.IDLE };
    case "checking":
      return {
        ...base,
        currentCaptureVersion: toVersionEntries(state.captureVersion),
        currentRun: state.run,
        status: DocHistoryVerificationStatus.CHECKING,
      };
    case "verified":
      return {
        ...base,
        currentRun: state.run,
        status: DocHistoryVerificationStatus.VERIFIED,
      };
    case "mismatch":
      return {
        ...base,
        currentRun: state.run,
        status: DocHistoryVerificationStatus.MISMATCH,
      };
    case "unavailable":
      return {
        ...base,
        currentContentKeyEpoch:
          state.reason === "epoch_key_unreachable"
            ? state.contentKeyEpoch
            : undefined,
        currentReason: state.reason,
        currentRun: state.run,
        status: DocHistoryVerificationStatus.UNAVAILABLE,
      };
    case "failed":
      return {
        ...base,
        currentMessage: state.message,
        currentRun: state.run,
        status: DocHistoryVerificationStatus.FAILED,
      };
  }
}

function encodeSettledResult(result: DocumentHistoryVerification | null): {
  eventContentKeyEpoch: number | undefined;
  eventLocalVersion: EncodedVersionEntry[];
  eventResultKind: DocHistoryVerificationResultKind;
  eventUnavailableReason: string;
} {
  if (result === null) {
    return {
      eventContentKeyEpoch: undefined,
      eventLocalVersion: [],
      eventResultKind: DocHistoryVerificationResultKind.NULL,
      eventUnavailableReason: "",
    };
  }
  if (result.status === "unavailable") {
    if (result.reason === "epoch_key_unreachable") {
      return {
        eventContentKeyEpoch: result.contentKeyEpoch,
        eventLocalVersion: [],
        eventResultKind:
          DocHistoryVerificationResultKind.UNAVAILABLE_EPOCH_UNREACHABLE,
        eventUnavailableReason: result.reason,
      };
    }
    return {
      eventContentKeyEpoch: undefined,
      eventLocalVersion: [],
      eventResultKind: DocHistoryVerificationResultKind.UNAVAILABLE_PLAIN,
      eventUnavailableReason: result.reason,
    };
  }
  return {
    eventContentKeyEpoch: undefined,
    eventLocalVersion: toVersionEntries(result.localVersion),
    eventResultKind:
      result.status === "mismatch"
        ? DocHistoryVerificationResultKind.MISMATCH
        : DocHistoryVerificationResultKind.VERIFIED,
    eventUnavailableReason: "",
  };
}

function encodeVerificationEvent(event: DocumentHistoryVerificationEvent): {
  eventContentKeyEpoch: number | undefined;
  eventKind: DocHistoryVerificationEventKind;
  eventLocalVersion: EncodedVersionEntry[];
  eventMessage: string;
  eventResultKind: DocHistoryVerificationResultKind;
  eventRun: number;
  eventUnavailableReason: string;
} {
  const base: {
    eventContentKeyEpoch: number | undefined;
    eventLocalVersion: EncodedVersionEntry[];
    eventMessage: string;
    eventResultKind: DocHistoryVerificationResultKind;
    eventRun: number;
    eventUnavailableReason: string;
  } = {
    eventContentKeyEpoch: undefined,
    eventLocalVersion: [],
    eventMessage: "",
    eventResultKind: DocHistoryVerificationResultKind.UNSPECIFIED,
    eventRun: 0,
    eventUnavailableReason: "",
  };
  switch (event.type) {
    case "requested":
      return {
        ...base,
        eventKind: DocHistoryVerificationEventKind.REQUESTED,
        eventRun: event.run,
      };
    case "progressed":
      return {
        ...base,
        eventKind: DocHistoryVerificationEventKind.PROGRESSED,
        eventRun: event.run,
      };
    case "settled":
      return {
        ...base,
        ...encodeSettledResult(event.result),
        eventKind: DocHistoryVerificationEventKind.SETTLED,
        eventRun: event.run,
      };
    case "failed":
      return {
        ...base,
        eventKind: DocHistoryVerificationEventKind.FAILED,
        eventMessage: event.message,
        eventRun: event.run,
      };
    case "capture-changed":
      return {
        ...base,
        eventKind: DocHistoryVerificationEventKind.CAPTURE_CHANGED,
      };
  }
}

function decodeVerificationEffects(
  state: DocumentHistoryVerificationState,
  event: DocumentHistoryVerificationEvent,
  rawEffects: ReadonlyArray<DocHistoryVerificationEffectKind>,
): ReadonlyArray<DocumentHistoryVerificationEffect> {
  if (rawEffects.length === 0) return NO_EFFECTS;
  const out: DocumentHistoryVerificationEffect[] = [];
  for (const kind of rawEffects) {
    if (
      kind === DocHistoryVerificationEffectKind.ABORT_STATE_RUN &&
      state.status === "checking"
    ) {
      out.push({ run: state.run, type: "abort" });
    } else if (
      kind === DocHistoryVerificationEffectKind.CLOSE_STATE_SIGNED &&
      state.status === "mismatch"
    ) {
      out.push({ signed: state.signed, type: "close-signed" });
    } else if (
      kind === DocHistoryVerificationEffectKind.CLOSE_EVENT_SIGNED &&
      event.type === "settled" &&
      event.result?.status === "mismatch"
    ) {
      out.push({ signed: event.result.signed, type: "close-signed" });
    }
  }
  return out;
}

function parsePlainUnavailableReason(reason: string): PlainUnavailableReason {
  switch (reason) {
    case "capture_outdated":
    case "interrupted":
    case "not_synced":
    case "offline":
    case "rejected":
    case "too_large":
    case "unsettled":
      return reason;
    default:
      throw new Error(`Unexpected verification unavailable reason: ${reason}`);
  }
}

function decodeUnavailableState(
  run: number,
  reason: string,
  contentKeyEpoch: number | undefined,
): DocumentHistoryVerificationState {
  if (reason === "epoch_key_unreachable" && contentKeyEpoch !== undefined) {
    return {
      contentKeyEpoch,
      reason: "epoch_key_unreachable",
      run,
      status: "unavailable",
    };
  }
  return {
    reason: parsePlainUnavailableReason(reason),
    run,
    status: "unavailable",
  };
}

function decodeSettledReport(event: DocumentHistoryVerificationEvent): {
  readonly report: DocumentHistoryVerificationReport;
  readonly signed: DocumentHistory | null;
} {
  if (
    event.type !== "settled" ||
    event.result === null ||
    event.result.status === "unavailable"
  ) {
    throw new Error("Verification settled transition missing report");
  }
  const { localVersion, ranges, serverAhead, voidUpdateCount } = event.result;
  return {
    report: { localVersion, ranges, serverAhead, voidUpdateCount },
    signed: event.result.status === "mismatch" ? event.result.signed : null,
  };
}

/**
 * Pure transition backed by `tearleads-viewmodels`. Returns the state to enter
 * and the effects the caller runs on entering it; an ignored event returns the
 * same state reference.
 */
export function transitionDocumentHistoryVerification(
  state: DocumentHistoryVerificationState,
  event: DocumentHistoryVerificationEvent,
): DocumentHistoryVerificationStep {
  const response =
    getRustSliceViewModelClient().transitionDocumentHistoryVerification({
      ...encodeVerificationState(state),
      ...encodeVerificationEvent(event),
    });
  const effects = decodeVerificationEffects(state, event, response.effects);
  if (!response.changed) {
    return { effects, state };
  }
  switch (response.status) {
    case DocHistoryVerificationStatus.IDLE:
      return { effects, state: IDLE_DOCUMENT_HISTORY_VERIFICATION };
    case DocHistoryVerificationStatus.CHECKING:
      if (
        response.useEventProgress &&
        event.type === "progressed" &&
        state.status === "checking"
      ) {
        return { effects, state: { ...state, progress: event.progress } };
      }
      if (event.type !== "requested") {
        throw new Error("Verification checking transition missing request");
      }
      return {
        effects,
        state: {
          captureVersion: event.captureVersion,
          progress: null,
          run: response.run,
          status: "checking",
        },
      };
    case DocHistoryVerificationStatus.VERIFIED:
      return {
        effects,
        state: {
          report: decodeSettledReport(event).report,
          run: response.run,
          status: "verified",
        },
      };
    case DocHistoryVerificationStatus.MISMATCH: {
      const settled = decodeSettledReport(event);
      if (settled.signed === null) {
        throw new Error("Verification mismatch transition missing signed copy");
      }
      return {
        effects,
        state: {
          report: settled.report,
          run: response.run,
          signed: settled.signed,
          status: "mismatch",
        },
      };
    }
    case DocHistoryVerificationStatus.UNAVAILABLE:
      return {
        effects,
        state: decodeUnavailableState(
          response.run,
          response.reason,
          response.contentKeyEpoch,
        ),
      };
    case DocHistoryVerificationStatus.FAILED:
      return {
        effects,
        state: {
          message: response.message,
          run: response.run,
          status: "failed",
        },
      };
    default:
      throw new Error(
        `Unexpected document history verification status: ${response.status}`,
      );
  }
}
