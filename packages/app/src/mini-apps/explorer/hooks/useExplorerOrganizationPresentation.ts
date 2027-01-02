import type { OrganizationDirectoryAndGroups } from "@tearleads/client-sdk";
import type { RuntimeSnapshot } from "../../../providers/sdk/TearleadsProvider";
import {
  type OrganizationReadModelDemandScope,
  useOrganizationReadModelDemand,
} from "../../../providers/sdk/useOrganizationReadModelDemand";
import { useExplorerAttributionUserLabels } from "./useExplorerAttributionUserLabels";

export function useExplorerOrganizationPresentation(input: {
  readonly appData: RuntimeSnapshot;
  readonly view: string;
}): {
  readonly projection: OrganizationDirectoryAndGroups | null;
  readonly resolveAttributionUserLabel: ReturnType<
    typeof useExplorerAttributionUserLabels
  >;
  readonly revision: number;
  readonly scope: OrganizationReadModelDemandScope | null;
} {
  // Roster profile names label writers in document info and history, and
  // share recipients and user grants in container info.
  const labelsPeople =
    input.view === "container-info" ||
    input.view === "document-info" ||
    input.view === "document-history";
  const demand = useOrganizationReadModelDemand({
    appData: input.appData,
    enabled: labelsPeople,
  });
  const resolveAttributionUserLabel = useExplorerAttributionUserLabels({
    appData: input.appData,
    enabled: labelsPeople,
    readModelProjection: demand.projection,
    readModelRevision: demand.revision,
  });
  return { ...demand, resolveAttributionUserLabel };
}
