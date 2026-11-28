import type { ContainerDocumentObjectSyncState } from "@tearleads/client-sdk";
import { ObjectSyncStateBadge } from "../../shared/explorer-items/ObjectSyncStateBadge";

export function ExplorerSyncStateBadge(params: {
  online: boolean;
  syncState: ContainerDocumentObjectSyncState;
}) {
  return <ObjectSyncStateBadge {...params} />;
}
