import type { EngineSliceStateMap } from "@tearleads/client-sdk";
import { useCallback, useMemo } from "react";
import { useIdentityEngineClient } from "../../providers/engine/useIdentityEngineClient";
import { useSyncQueuesEngineSlice } from "../sync-queues/useSyncQueuesEngineSlice";

export type UnmadeGroupChange =
  EngineSliceStateMap["sync-queues"]["notices"][number];

/**
 * The changes of this organization's groups that this device sent and that were not made,
 * newest first. Each stays until the user has dismissed it, here or in Explorer. An open
 * Explorer shows it until it reads its list again.
 */
export function useUnmadeGroupChanges(organizationId: string): {
  readonly changes: readonly UnmadeGroupChange[];
  readonly dismiss: (noticeId: string) => Promise<void>;
} {
  const client = useIdentityEngineClient();
  const notices = useSyncQueuesEngineSlice()?.state?.notices;
  const changes = useMemo(
    () =>
      (notices ?? []).filter(
        (notice) =>
          notice.kind === "group_change_not_made" &&
          notice.organizationId === organizationId,
      ),
    [notices, organizationId],
  );
  const dismiss = useCallback(
    async (noticeId: string) => {
      await client?.dispatch({ method: "dismissLocalSyncNotice", noticeId });
    },
    [client],
  );
  return { changes, dismiss };
}
