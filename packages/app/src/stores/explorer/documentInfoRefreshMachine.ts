import type {
  DocumentInfo,
  DocumentListAvatar,
  EngineClientCommandResult,
} from "@tearleads/client-sdk";

export type DocumentInfoLocalDetails = DocumentInfo["local"];
export type EngineDocumentSummarySnapshot = Extract<
  EngineClientCommandResult,
  { kind: "documentSummary" }
>["document"];

export type DocumentInfoRefreshState =
  | { readonly status: "unobserved" }
  | {
      readonly status: "tracking";
      readonly summary: EngineDocumentSummarySnapshot;
    };

export const INITIAL_DOCUMENT_INFO_REFRESH_STATE: DocumentInfoRefreshState = {
  status: "unobserved",
};

export type DocumentInfoRefreshEvent =
  | {
      readonly summary: EngineDocumentSummarySnapshot;
      readonly type: "baseline-captured";
    }
  | {
      readonly hasError: boolean;
      readonly loadedLocal: DocumentInfoLocalDetails | null;
      readonly summary: EngineDocumentSummarySnapshot;
      readonly type: "summary-inspected";
    };

export interface DocumentInfoRefreshTransition {
  readonly reload: boolean;
  readonly state: DocumentInfoRefreshState;
}

function sameAvatarSummary(
  left:
    | DocumentListAvatar
    | {
        readonly byteLength: number;
        readonly mimeType: string | null;
        readonly storageKey: string;
      }
    | null
    | undefined,
  right:
    | {
        readonly byteLength: number;
        readonly mimeType: string | null;
        readonly storageKey: string;
      }
    | null
    | undefined,
): boolean {
  if (!left || !right) {
    return !left && !right;
  }
  return (
    left.storageKey === right.storageKey &&
    left.byteLength === right.byteLength &&
    left.mimeType === right.mimeType
  );
}

function sameEngineSummary(
  left: EngineDocumentSummarySnapshot,
  right: EngineDocumentSummarySnapshot,
): boolean {
  if (!left || !right) {
    return !left && !right;
  }
  return (
    sameAvatarSummary(left.avatar, right.avatar) &&
    left.updatedAt === right.updatedAt &&
    left.documentId === right.documentId &&
    (left.icon ?? null) === (right.icon ?? null) &&
    left.title === right.title &&
    (left.containerId ?? null) === (right.containerId ?? null)
  );
}

function didLocalSummaryChangeForInfo(
  current: DocumentInfoLocalDetails,
  summary: EngineDocumentSummarySnapshot,
): boolean {
  if (!summary) {
    return (
      current.avatar !== undefined ||
      current.title !== null ||
      current.updatedAt !== null
    );
  }
  return (
    !sameAvatarSummary(current.avatar, summary.avatar) ||
    current.updatedAt !== summary.updatedAt ||
    current.documentId !== summary.documentId ||
    current.icon !== (summary.icon ?? null) ||
    current.title !== summary.title ||
    current.containerId !== (summary.containerId ?? null)
  );
}

/**
 * Pure transition for coalesced Document Info engine invalidations.
 *
 * When a load has failed (`hasError`), compares against the last tracked
 * summary baseline—even when a previously loaded `local` snapshot is still on
 * screen—so unrelated workspace writes never clear the error or spam remote
 * reloads, while a real local change to this document retries once.
 */
export function transitionDocumentInfoRefresh(
  state: DocumentInfoRefreshState,
  event: DocumentInfoRefreshEvent,
): DocumentInfoRefreshTransition {
  if (event.type === "baseline-captured") {
    return {
      reload: false,
      state:
        state.status === "unobserved"
          ? { status: "tracking", summary: event.summary }
          : state,
    };
  }

  const nextState: DocumentInfoRefreshState = {
    status: "tracking",
    summary: event.summary,
  };
  if (event.hasError) {
    if (state.status === "unobserved") {
      return { reload: false, state: nextState };
    }
    return {
      reload: !sameEngineSummary(state.summary, event.summary),
      state: nextState,
    };
  }
  if (!event.loadedLocal) {
    return { reload: true, state: nextState };
  }
  return {
    reload: didLocalSummaryChangeForInfo(event.loadedLocal, event.summary),
    state: nextState,
  };
}
