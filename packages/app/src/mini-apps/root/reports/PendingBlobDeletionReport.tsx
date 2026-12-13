import { useCallback } from "react";
import { useRootAdminClient } from "../../../providers/engine/useRootAdminClient";
import { PendingBlobDeletionView } from "../../shared/pending-deletion/PendingBlobDeletionView";

export function PendingBlobDeletionReport() {
  const root = useRootAdminClient();
  const request = useCallback(
    (cursor: string | null) =>
      root.listPendingBlobDeletions({
        limit: 50,
        ...(cursor === null ? {} : { cursor }),
      }),
    [root],
  );
  return <PendingBlobDeletionView request={request} showOrganization />;
}
