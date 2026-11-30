import type { RootOrganizationIdentity } from "@tearleads/client-sdk";
import type { ReactNode } from "react";
import { MiniAppTableText } from "../../../components/mini-app/MiniAppTable";
import { formatRootTimestamp } from "../identities/rootDisplay";

/** Seat and sync-pause cell contents shared by both roster tables. */
export function rosterSeatAndSyncCells(
  roster: RootOrganizationIdentity["roster"],
): { seat: ReactNode; sync: ReactNode } {
  return {
    seat: (
      <MiniAppTableText muted={!roster.holdsSeat}>
        {roster.holdsSeat ? "Yes" : "No"}
      </MiniAppTableText>
    ),
    sync: (
      <MiniAppTableText muted={roster.syncPausedAt === null} truncate={false}>
        {roster.syncPausedAt === null
          ? "Not paused"
          : `Paused ${formatRootTimestamp(roster.syncPausedAt)}`}
      </MiniAppTableText>
    ),
  };
}
