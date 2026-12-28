import {
  listEngineAccessiblePendingBlobDeletions,
  listEnginePendingBlobDeletions,
} from "@tearleads/client-sdk/engine-workflows";
import { useCallback } from "react";
import { useIdentityEngineClient } from "../../../providers/engine/useIdentityEngineClient";
import { useOptionalAppHostConfig } from "../../../providers/host/AppHostConfigProvider";
import { useTearleads } from "../../../providers/sdk/TearleadsProvider";
import { PendingBlobDeletionView } from "../../shared/pending-deletion/PendingBlobDeletionView";

const ACCESSIBLE_DESCRIPTION =
  "Server snapshot of unreferenced encrypted blobs from documents you can currently access, including grace-period, collection-eligible, and post-pruning physical deletions with recorded provenance. Legacy pruned rows without provenance and blobs outside your access are omitted. Eligibility is not a deletion deadline; maintenance may retry later. Reattaching before collection cancels deletion. This is not a recovery or attachment-history view.";

const ACCESSIBLE_EMPTY_MESSAGE = "No accessible blobs are pending deletion.";

export function OrganizationPendingBlobDeletion({
  isOrgAdmin,
  organizationId,
}: {
  isOrgAdmin: boolean;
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
      if (isOrgAdmin) {
        return engineClient
          ? listEnginePendingBlobDeletions(
              engineClient,
              organizationId,
              query,
              {
                apiBaseUrl,
                tearleads,
              },
            )
          : tearleads.organizations.listPendingBlobDeletions(
              organizationId,
              query,
            );
      }
      return engineClient
        ? listEngineAccessiblePendingBlobDeletions(
            engineClient,
            organizationId,
            query,
            {
              apiBaseUrl,
              tearleads,
            },
          )
        : tearleads.organizations.listAccessiblePendingBlobDeletions(
            organizationId,
            query,
          );
    },
    [apiBaseUrl, engineClient, isOrgAdmin, organizationId, tearleads],
  );
  return (
    <PendingBlobDeletionView
      {...(isOrgAdmin
        ? {}
        : {
            description: ACCESSIBLE_DESCRIPTION,
            emptyMessage: ACCESSIBLE_EMPTY_MESSAGE,
          })}
      request={request}
    />
  );
}
