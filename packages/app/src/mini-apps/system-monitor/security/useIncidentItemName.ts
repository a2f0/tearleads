import type { SecurityIncident } from "@tearleads/client-sdk";
import { useCallback } from "react";
import {
  useTearleads,
  useTearleadsRuntime,
} from "../../../providers/sdk/TearleadsProvider";
import { useDomainDocumentQueries } from "../../../providers/sdk/useDomainDocumentQueries";
import { useAsyncDerivedState } from "../../../utils/useAsyncDerivedState";

const noName = (): string | null => null;

/**
 * The title of the item an incident names by its local id, or null. The ledger
 * holds identifiers only, so the title is read from this device's database and
 * stays out of the support report.
 */
export function useIncidentItemName(
  incident: Pick<SecurityIncident, "objectId" | "objectKind">,
): string | null {
  const { logError } = useTearleads();
  const documentQueries = useDomainDocumentQueries(useTearleadsRuntime());
  return useAsyncDerivedState({
    createEmptyValue: noName,
    derive: useCallback(
      async (localId: string) =>
        (await documentQueries.loadDocumentSummary(localId))?.title ?? null,
      [documentQueries],
    ),
    errorMessage: "Failed to read the name of an incident's item",
    logError,
    source: incident.objectKind === "document" ? incident.objectId : null,
  });
}
