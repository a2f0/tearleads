import type {
  DocumentInfo,
  DocumentListAvatar,
  EngineClientCommandResult,
} from "@tearleads/client-sdk";
import { useEffect, useRef } from "react";
import { subscribeEngineDocumentListChanges } from "../../providers/engine/useEngineSlice";
import { useIdentityEngineClient } from "../../providers/engine/useIdentityEngineClient";

type DocumentInfoLocalDetails = DocumentInfo["local"];

const DOCUMENT_INFO_CHANGE_COALESCE_MS = 200;

function sameAvatarSummary(
  left: DocumentListAvatar | undefined,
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

function didLocalSummaryChangeForInfo(
  current: DocumentInfoLocalDetails,
  summary: Extract<
    EngineClientCommandResult,
    { kind: "documentSummary" }
  >["document"],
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
 * Coalesces workspace-wide engine document/attachment invalidations while a
 * Document Info panel is mounted, checking local SQLite metadata for `localId`
 * before signaling a reload so edits to other documents do not refetch Info.
 */
export function useExplorerDocumentInfoEngineChanges(input: {
  readonly getLoadedLocal: () => DocumentInfoLocalDetails | null;
  readonly localId: string;
  readonly onChange: () => void;
}): void {
  const { getLoadedLocal, localId, onChange } = input;
  const engineClient = useIdentityEngineClient();
  const callbacksRef = useRef({ getLoadedLocal, onChange });
  callbacksRef.current = { getLoadedLocal, onChange };

  useEffect(() => {
    if (!engineClient) {
      return undefined;
    }
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const inspect = async () => {
      const currentLocal = callbacksRef.current.getLoadedLocal();
      if (!currentLocal) {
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
      const latestLocal = callbacksRef.current.getLoadedLocal();
      if (
        !latestLocal ||
        didLocalSummaryChangeForInfo(latestLocal, res.document)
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
