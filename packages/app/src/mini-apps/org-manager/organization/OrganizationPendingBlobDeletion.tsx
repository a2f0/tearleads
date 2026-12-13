import { useCallback } from "react";
import { listEnginePendingBlobDeletions } from "../../../providers/engine/engineOrgQueries";
import { useIdentityEngineClient } from "../../../providers/engine/useIdentityEngineClient";
import { useTearleads } from "../../../providers/sdk/TearleadsProvider";
import { PendingBlobDeletionView } from "../../shared/pending-deletion/PendingBlobDeletionView";

export function OrganizationPendingBlobDeletion({
  organizationId,
}: {
  organizationId: string;
}) {
  const tearleads = useTearleads();
  const engineClient = useIdentityEngineClient();
  const request = useCallback(
    (cursor: string | null) => {
      const query = {
        limit: 50,
        ...(cursor === null ? {} : { cursor }),
      };
      return engineClient
        ? listEnginePendingBlobDeletions(engineClient, organizationId, query)
        : tearleads.organizations.listPendingBlobDeletions(
            organizationId,
            query,
          );
    },
    [engineClient, organizationId, tearleads],
  );
  return <PendingBlobDeletionView request={request} />;
}
