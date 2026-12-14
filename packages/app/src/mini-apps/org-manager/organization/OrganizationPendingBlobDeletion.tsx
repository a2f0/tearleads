import { useCallback } from "react";
import { listEnginePendingBlobDeletions } from "../../../providers/engine/engineOrgQueries";
import { useIdentityEngineClient } from "../../../providers/engine/useIdentityEngineClient";
import { useOptionalAppHostConfig } from "../../../providers/host/AppHostConfigProvider";
import { useTearleads } from "../../../providers/sdk/TearleadsProvider";
import { PendingBlobDeletionView } from "../../shared/pending-deletion/PendingBlobDeletionView";

export function OrganizationPendingBlobDeletion({
  organizationId,
}: {
  organizationId: string;
}) {
  const tearleads = useTearleads();
  const engineClient = useIdentityEngineClient();
  const apiBaseUrl = useOptionalAppHostConfig()?.apiBaseUrl;
  const request = useCallback(
    (cursor: string | null) => {
      const query = {
        limit: 50,
        ...(cursor === null ? {} : { cursor }),
      };
      return engineClient
        ? listEnginePendingBlobDeletions(engineClient, organizationId, query, {
            apiBaseUrl,
            tearleads,
          })
        : tearleads.organizations.listPendingBlobDeletions(
            organizationId,
            query,
          );
    },
    [apiBaseUrl, engineClient, organizationId, tearleads],
  );
  return <PendingBlobDeletionView request={request} />;
}
