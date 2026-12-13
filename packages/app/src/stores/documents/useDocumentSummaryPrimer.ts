import type { DocumentSummary } from "@tearleads/client-sdk";
import { useCallback } from "react";
import { useOptionalEngineHost } from "../../providers/engine/EngineProvider";
import {
  useTearleads,
  useTearleadsRuntime,
} from "../../providers/sdk/TearleadsProvider";
import { primeDocumentSummaries } from "./primeDocumentSummaries";

/** Visible rows need decrypted titles even when their editor stays closed. */
export function useDocumentSummaryPrimer(): (
  summaries: ReadonlyArray<DocumentSummary>,
) => void {
  const tearleads = useTearleads();
  const runtime = useTearleadsRuntime();
  const engineClient = useOptionalEngineHost()?.client ?? null;
  const { execSql } = runtime.infra;
  const { domainScope } = runtime.state;
  const { organizationId, userId } = runtime.auth;
  return useCallback(
    (summaries: ReadonlyArray<DocumentSummary>) => {
      if (engineClient) {
        // The Rust engine's document index and summary queries already return
        // decrypted titles directly from SQLite; client-side priming is only
        // needed for the legacy JS summary cache.
        return;
      }
      const isCurrent = () => {
        const current = tearleads.runtime.input();
        return (
          current.infra.dbStatus === "ready" &&
          current.infra.execSql === execSql &&
          current.state.domainScope === domainScope &&
          current.auth.organizationId === organizationId &&
          current.auth.userId === userId
        );
      };
      if (!isCurrent()) return;
      primeDocumentSummaries({
        documentLinks: tearleads.containerContents.documentLinks(),
        isCurrent,
        summaries,
      });
    },
    [domainScope, engineClient, execSql, organizationId, tearleads, userId],
  );
}
