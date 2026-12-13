import type { DocumentSummary } from "@tearleads/client-sdk";
import { useCallback } from "react";
import { useOptionalEngineHost } from "../../providers/engine/EngineProvider";
import { loadEngineDocumentSummary } from "../../providers/engine/engineDocumentQueries";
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
  const { dbStatus, execSql } = runtime.infra;
  const { domainScope } = runtime.state;
  const { organizationId, userId } = runtime.auth;
  return useCallback(
    (summaries: ReadonlyArray<DocumentSummary>) => {
      if (engineClient) {
        if (dbStatus !== "ready") return;
        for (const summary of summaries) {
          void loadEngineDocumentSummary(engineClient, summary.id).catch(
            () => undefined,
          );
        }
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
    [
      dbStatus,
      domainScope,
      engineClient,
      execSql,
      organizationId,
      tearleads,
      userId,
    ],
  );
}
