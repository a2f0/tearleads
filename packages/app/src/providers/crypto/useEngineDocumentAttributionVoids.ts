import type { EngineClient } from "@tearleads/client-sdk";
import { listEngineDocumentFinalVoidUpdateIds } from "@tearleads/client-sdk/engine-workflows";
import { useCallback, useLayoutEffect, useRef } from "react";
import { useOptionalEngineHost } from "../engine/EngineProvider";
import { resolveReadyEngineClientForIdentity } from "../engine/resolveReadyEngineClientForIdentity";
import {
  useRegisterDocumentFinalVoidUpdateIdsLoader,
  useTearleads,
} from "../sdk/TearleadsProvider";

/**
 * Wires the active identity's Rust `EngineClient` final void-verdict reader
 * into `TearleadsProvider` so compact attribution, Document Info, row writers,
 * and per-upload range views all exclude locally voided updates.
 *
 * Stays registered while mounted and returns `null` whenever no ready engine
 * exists for the active identity, so attribution reads fail closed instead of
 * falling back to unfiltered server attribution while the engine opens,
 * switches identities, or waits on a tab lock.
 */
export function useEngineDocumentAttributionVoids(
  activeEngineClient: EngineClient | null,
): void {
  const tearleads = useTearleads();
  const engineHost = useOptionalEngineHost();
  const getHostSnapshot = engineHost?.getHostSnapshot;
  const activeClientRef = useRef<EngineClient | null>(activeEngineClient);
  useLayoutEffect(() => {
    activeClientRef.current = activeEngineClient;
  }, [activeEngineClient]);
  const loader = useCallback(
    async (documentId: string) => {
      const liveClient = getHostSnapshot
        ? resolveReadyEngineClientForIdentity(
            getHostSnapshot(),
            tearleads.identity.signingFingerprint,
          )
        : activeClientRef.current;
      if (!liveClient) {
        return null;
      }
      return listEngineDocumentFinalVoidUpdateIds(liveClient, documentId);
    },
    [getHostSnapshot, tearleads],
  );
  useRegisterDocumentFinalVoidUpdateIdsLoader(loader);
}
