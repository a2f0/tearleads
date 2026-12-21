import type { EngineClient } from "@tearleads/client-sdk";
import { listEngineDocumentFinalVoidUpdateIds } from "@tearleads/client-sdk/engine-workflows";
import { useCallback } from "react";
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
 */
export function useEngineDocumentAttributionVoids(
  activeEngineClient: EngineClient | null,
): void {
  const tearleads = useTearleads();
  const engineHost = useOptionalEngineHost();
  const loader = useCallback(
    async (documentId: string) => {
      const liveClient = engineHost
        ? resolveReadyEngineClientForIdentity(
            engineHost.getHostSnapshot(),
            tearleads.identity.signingFingerprint,
          )
        : activeEngineClient;
      if (!liveClient) {
        return [];
      }
      return listEngineDocumentFinalVoidUpdateIds(liveClient, documentId);
    },
    [activeEngineClient, engineHost, tearleads],
  );
  useRegisterDocumentFinalVoidUpdateIdsLoader(
    activeEngineClient ? loader : null,
  );
}
