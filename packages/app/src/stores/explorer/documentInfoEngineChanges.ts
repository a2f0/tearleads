import type {
  DocumentInfo,
  DocumentListAvatar,
  EngineClientCommandResult,
} from "@tearleads/client-sdk";
import { useEffect, useRef } from "react";
import { subscribeEngineDocumentListChanges } from "../../providers/engine/useEngineSlice";
import { useIdentityEngineClient } from "../../providers/engine/useIdentityEngineClient";

type DocumentInfoLocalDetails = DocumentInfo["local"];

type EngineDocumentSummary = Extract<
  EngineClientCommandResult,
  { kind: "documentSummary" }
>["document"];

const DOCUMENT_INFO_CHANGE_COALESCE_MS = 200;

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
  left: EngineDocumentSummary,
  right: EngineDocumentSummary,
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
  summary: EngineDocumentSummary,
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

interface ObservedSummaryState {
  initialized: boolean;
  summary: EngineDocumentSummary;
}

function shouldReloadAfterSummaryCheck(input: {
  readonly hasError: boolean;
  readonly lastObserved: ObservedSummaryState;
  readonly latestLocal: DocumentInfoLocalDetails | null;
  readonly summary: EngineDocumentSummary;
}): boolean {
  const { hasError, lastObserved, latestLocal, summary } = input;
  if (latestLocal) {
    lastObserved.initialized = true;
    lastObserved.summary = summary;
    return didLocalSummaryChangeForInfo(latestLocal, summary);
  }
  if (!hasError) {
    return true;
  }
  if (!lastObserved.initialized) {
    lastObserved.initialized = true;
    lastObserved.summary = summary;
    return false;
  }
  if (sameEngineSummary(lastObserved.summary, summary)) {
    return false;
  }
  lastObserved.summary = summary;
  return true;
}

/**
 * Coalesces workspace-wide engine document/attachment invalidations while a
 * Document Info panel is mounted, checking local SQLite metadata for `localId`
 * before signaling a reload so edits to other documents do not refetch Info.
 */
export function useExplorerDocumentInfoEngineChanges(input: {
  readonly getLoadedLocal: () => DocumentInfoLocalDetails | null;
  readonly hasError: () => boolean;
  readonly localId: string;
  readonly onChange: () => void;
}): void {
  const { getLoadedLocal, hasError, localId, onChange } = input;
  const engineClient = useIdentityEngineClient();
  const callbacksRef = useRef({ getLoadedLocal, hasError, onChange });
  callbacksRef.current = { getLoadedLocal, hasError, onChange };

  useEffect(() => {
    if (!engineClient) {
      return undefined;
    }
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const lastObserved: ObservedSummaryState = {
      initialized: false,
      summary: null,
    };

    const inspect = async () => {
      if (
        !callbacksRef.current.getLoadedLocal() &&
        !callbacksRef.current.hasError()
      ) {
        callbacksRef.current.onChange();
        return;
      }
      const res = await engineClient
        .dispatch({
          localId,
          method: "loadDocumentSummary",
          requireHydrated: false,
        })
        .catch(() => null);
      if (cancelled || res?.kind !== "documentSummary") {
        return;
      }
      if (
        shouldReloadAfterSummaryCheck({
          hasError: callbacksRef.current.hasError(),
          lastObserved,
          latestLocal: callbacksRef.current.getLoadedLocal(),
          summary: res.document,
        })
      ) {
        callbacksRef.current.onChange();
      }
    };
    const unsubscribe = subscribeEngineDocumentListChanges(engineClient, () => {
      if (timer !== null) {
        return;
      }
      timer = setTimeout(() => {
        timer = null;
        if (!cancelled) {
          void inspect();
        }
      }, DOCUMENT_INFO_CHANGE_COALESCE_MS);
    });
    return () => {
      cancelled = true;
      unsubscribe();
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
    };
  }, [engineClient, localId]);
}
