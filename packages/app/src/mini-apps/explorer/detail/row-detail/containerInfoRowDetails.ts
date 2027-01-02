import type { ContainerInfo } from "@tearleads/client-sdk";
import {
  EXPLORER_LABELS,
  getExplorerContainerInfoGrantSummaryLabel,
  getExplorerContainerInfoRecipientSummaryLabel,
} from "../../labels";
import {
  type ExplorerInfoRowDetail,
  formatExplorerInfoRowDetailTime,
  rowDetailId,
  rowDetailText,
} from "./ExplorerInfoRowDetail";

type ContainerRemoteInfo = NonNullable<ContainerInfo["remoteInfo"]>;
export type SecurityPathEntry = NonNullable<
  ContainerRemoteInfo["security"]
>["path"][number];
export type SyncCursor = ContainerRemoteInfo["syncCursors"][number];

/** The folder alone: its manifest changes while the entry stays the same. */
export function getSecurityPathKey(entry: SecurityPathEntry): string {
  return entry.containerId;
}

export function getSecurityPathDetail(
  entry: SecurityPathEntry,
  containerName: string,
): ExplorerInfoRowDetail {
  return {
    fields: [
      rowDetailText(EXPLORER_LABELS.infoRowDetailContainerRow, containerName),
      rowDetailId(
        EXPLORER_LABELS.infoRowDetailContainerIdRow,
        entry.containerId,
      ),
      rowDetailId(
        EXPLORER_LABELS.infoRowDetailManifestHashRow,
        entry.manifestHash,
      ),
      rowDetailId(EXPLORER_LABELS.infoRowDetailEventHashRow, entry.eventHash),
      rowDetailText(
        EXPLORER_LABELS.containerInfoSecurityKeyEpochRow,
        String(entry.containerKeyEpoch),
      ),
      rowDetailId(
        EXPLORER_LABELS.infoRowDetailKeyEpochIdRow,
        entry.containerKeyEpochId,
      ),
      rowDetailText(
        EXPLORER_LABELS.containerInfoRecipientsColumn,
        getExplorerContainerInfoRecipientSummaryLabel(entry),
      ),
      rowDetailText(
        EXPLORER_LABELS.infoRowDetailGrantsRow,
        getExplorerContainerInfoGrantSummaryLabel(entry),
      ),
    ],
    title: EXPLORER_LABELS.infoRowDetailPathEntryTitle,
  };
}

export function getSyncCursorKey(cursor: SyncCursor): string {
  return `${cursor.laneKind}:${cursor.laneId}`;
}

/** The lane as its row spells it: kind, then id. */
export function getSyncCursorLaneId(cursor: SyncCursor): string {
  return `${cursor.laneKind}/${cursor.laneId}`;
}

export function getSyncCursorDetail(cursor: SyncCursor): ExplorerInfoRowDetail {
  return {
    fields: [
      rowDetailText(EXPLORER_LABELS.containerInfoLaneColumn, cursor.label),
      rowDetailId(
        EXPLORER_LABELS.infoRowDetailLaneIdRow,
        getSyncCursorLaneId(cursor),
      ),
      rowDetailText(
        EXPLORER_LABELS.containerInfoCursorColumn,
        formatExplorerInfoRowDetailTime(cursor.watermarkUpdatedAt) ??
          EXPLORER_LABELS.containerInfoNoLocalCursor,
      ),
      rowDetailId(
        EXPLORER_LABELS.infoRowDetailWatermarkIdRow,
        cursor.watermarkId,
      ),
      rowDetailText(
        EXPLORER_LABELS.containerInfoSavedColumn,
        formatExplorerInfoRowDetailTime(cursor.savedAt),
      ),
    ],
    title: EXPLORER_LABELS.infoRowDetailSyncCursorTitle,
  };
}
