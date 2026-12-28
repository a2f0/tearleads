import type { ContainerInfo } from "@tearleads/client-sdk";
import {
  MiniAppCopyValue,
  MiniAppInfoHeading,
  MiniAppInfoSection,
  MiniAppStatus,
} from "../../../../components/mini-app/MiniAppLayout";
import {
  MiniAppCompactTableCell,
  type MiniAppCompactTableField,
  MiniAppCompactTableHeader,
  MiniAppKeyValueList,
  MiniAppKeyValueRow,
  MiniAppTableCell,
  type MiniAppTableColumn,
  MiniAppTableRow,
  MiniAppTableText,
} from "../../../../components/mini-app/MiniAppTable";
import { formatMiniAppDateTime } from "../../../../utils/formatMiniAppDate";
import {
  EXPLORER_LABELS,
  getExplorerContainerInfoEventLabel,
  getExplorerContainerInfoManifestHistoryLabel,
  getExplorerContainerInfoPathSummaryLabel,
} from "../../labels";
import { compactId } from "../compactId";
import { ExplorerInfoIdRow } from "../ExplorerInfoIdRow";
import {
  getSecurityPathDetail,
  getSecurityPathGrantSummary,
  getSecurityPathKey,
  getSecurityPathRecipientSummary,
  getSyncCursorDetail,
  getSyncCursorKey,
  getSyncCursorLaneId,
  type SecurityPathEntry,
  type SyncCursor,
} from "../row-detail/containerInfoRowDetails";
import {
  ExplorerInfoRowDetailButton,
  type ExplorerInfoRowDetailOpeners,
  useExplorerInfoRowDetail,
} from "../row-detail/ExplorerInfoRowDetail";
import { ExplorerInfoTable } from "../row-detail/ExplorerInfoTable";

type ContainerRemoteInfo = NonNullable<ContainerInfo["remoteInfo"]>;

type FoldableColumn = { readonly id: string; readonly label: string };

/**
 * Folded, the first column leads and the rest share the muted second line
 * under their own header labels (these values are ids and counts, so they are
 * not self-describing). Unfolded, every column stands on its own.
 */
function foldableColumns(
  primary: FoldableColumn,
  secondary: ReadonlyArray<FoldableColumn>,
): (compact: boolean) => ReadonlyArray<MiniAppTableColumn> {
  return (compact) => {
    if (compact) {
      return [
        {
          header: (
            <MiniAppCompactTableHeader
              primary={[{ id: primary.id, text: primary.label }]}
              secondary={secondary.map((column) => ({
                id: column.id,
                text: column.label,
              }))}
            />
          ),
          id: "summary",
        },
      ];
    }

    return [primary, ...secondary].map((column) => ({
      header: column.label,
      id: column.id,
    }));
  };
}

/** The folded row's muted second line, shared by header and body. */
const SECURITY_PATH_SECONDARY_COLUMNS = [
  { id: "manifest", label: EXPLORER_LABELS.containerInfoManifestColumn },
  { id: "epoch", label: EXPLORER_LABELS.containerInfoSecurityKeyEpochRow },
  { id: "recipients", label: EXPLORER_LABELS.containerInfoRecipientsColumn },
] as const;

const getSecurityPathColumns = foldableColumns(
  { id: "path", label: EXPLORER_LABELS.containerInfoPathColumn },
  SECURITY_PATH_SECONDARY_COLUMNS,
);

function getSecurityPathSecondaryFields(
  entry: SecurityPathEntry,
): ReadonlyArray<MiniAppCompactTableField> {
  const [manifest, epoch, recipients] = SECURITY_PATH_SECONDARY_COLUMNS;
  const eventLabel = getExplorerContainerInfoEventLabel(
    compactId(entry.eventHash),
  );
  return [
    {
      ...manifest,
      text: `${compactId(entry.manifestHash)} · ${eventLabel}`,
      title: `${entry.manifestHash} ${entry.eventHash}`,
    },
    {
      ...epoch,
      text: `${entry.containerKeyEpoch} / ${compactId(entry.containerKeyEpochId)}`,
      title: entry.containerKeyEpochId,
    },
    {
      ...recipients,
      text: `${getSecurityPathRecipientSummary(entry)} · ${getSecurityPathGrantSummary(entry)}`,
    },
  ];
}

function SecurityPathRow(params: {
  compact: boolean;
  containerName: string;
  entry: SecurityPathEntry;
  openers: ExplorerInfoRowDetailOpeners;
}) {
  const { compact, containerName, entry, openers } = params;
  const detailButton = (
    <ExplorerInfoRowDetailButton
      openers={openers}
      text={containerName}
      title={entry.containerId}
    />
  );
  if (compact) {
    return (
      <MiniAppTableRow interactive onActivate={openers.openFromRow}>
        <MiniAppCompactTableCell
          primary={[
            { content: detailButton, id: "path", title: entry.containerId },
          ]}
          secondary={getSecurityPathSecondaryFields(entry)}
        />
      </MiniAppTableRow>
    );
  }

  return (
    <MiniAppTableRow interactive onActivate={openers.openFromRow}>
      <MiniAppTableCell>{detailButton}</MiniAppTableCell>
      <MiniAppTableCell>
        <MiniAppTableText title={entry.manifestHash}>
          {compactId(entry.manifestHash)}
        </MiniAppTableText>
        <MiniAppTableText title={entry.eventHash}>
          <code>
            {getExplorerContainerInfoEventLabel(compactId(entry.eventHash))}
          </code>
        </MiniAppTableText>
      </MiniAppTableCell>
      <MiniAppTableCell>
        <MiniAppTableText>{entry.containerKeyEpoch}</MiniAppTableText>
        <MiniAppTableText title={entry.containerKeyEpochId}>
          <code>{compactId(entry.containerKeyEpochId)}</code>
        </MiniAppTableText>
      </MiniAppTableCell>
      <MiniAppTableCell>
        <MiniAppTableText>
          {getSecurityPathRecipientSummary(entry)}
        </MiniAppTableText>
        <MiniAppTableText>
          {getSecurityPathGrantSummary(entry)}
        </MiniAppTableText>
      </MiniAppTableCell>
    </MiniAppTableRow>
  );
}

function SecuritySummaryList(params: {
  security: NonNullable<ContainerRemoteInfo["security"]>;
}) {
  const { security } = params;
  return (
    <MiniAppKeyValueList>
      <ExplorerInfoIdRow
        label={EXPLORER_LABELS.containerInfoSecurityManifestHashRow}
        value={security.currentManifestHash}
      />
      <MiniAppKeyValueRow
        label={EXPLORER_LABELS.containerInfoSecurityKeyEpochRow}
      >
        {security.currentContainerKeyEpoch} /{" "}
        <MiniAppCopyValue
          display={compactId(security.currentContainerKeyEpochId)}
          label={EXPLORER_LABELS.containerInfoSecurityKeyEpochRow}
          value={security.currentContainerKeyEpochId}
        />
      </MiniAppKeyValueRow>
      <ExplorerInfoIdRow
        label={EXPLORER_LABELS.containerInfoSecurityParentKeyEpochRow}
        value={security.currentParentContainerKeyEpochId}
      />
      <MiniAppKeyValueRow
        label={EXPLORER_LABELS.containerInfoManifestHistoryRow}
      >
        {getExplorerContainerInfoManifestHistoryLabel(
          security.currentManifestHistoryCount,
        )}
      </MiniAppKeyValueRow>
      <MiniAppKeyValueRow label={EXPLORER_LABELS.containerInfoPathRow}>
        {getExplorerContainerInfoPathSummaryLabel({
          pathLength: security.pathLength,
          referencedPrincipalCount: security.currentReferencedPrincipalCount,
        })}
      </MiniAppKeyValueRow>
    </MiniAppKeyValueList>
  );
}

export function ExplorerContainerInfoSecuritySection(params: {
  containerNamesById: ReadonlyMap<string, string>;
  remoteInfo: ContainerRemoteInfo;
}) {
  const { containerNamesById, remoteInfo } = params;
  const security = remoteInfo.security;
  const getName = (entry: SecurityPathEntry) =>
    containerNamesById.get(entry.containerId) ?? compactId(entry.containerId);
  const { getRowDetailOpeners, openRow } = useExplorerInfoRowDetail({
    allRowsLoaded: true,
    getDetail: (entry) => getSecurityPathDetail(entry, getName(entry)),
    getKey: getSecurityPathKey,
    rows: security?.path ?? [],
  });
  if (!security || openRow) {
    return openRow;
  }

  return (
    <MiniAppInfoSection heading={EXPLORER_LABELS.containerInfoSecurityHeading}>
      <SecuritySummaryList security={security} />
      <MiniAppInfoHeading>
        {EXPLORER_LABELS.containerInfoPathHeading}
      </MiniAppInfoHeading>
      <ExplorerInfoTable
        ariaLabel={EXPLORER_LABELS.containerInfoPathHeading}
        getColumns={getSecurityPathColumns}
        getRowDetailOpeners={getRowDetailOpeners}
        renderRow={(entry, compact, openers) => (
          <SecurityPathRow
            compact={compact}
            containerName={getName(entry)}
            entry={entry}
            key={getSecurityPathKey(entry)}
            openers={openers}
          />
        )}
        rows={security.path}
      />
    </MiniAppInfoSection>
  );
}

/** The folded row's muted second line, shared by header and body. */
const SYNC_CURSOR_SECONDARY_COLUMNS = [
  { id: "cursor", label: EXPLORER_LABELS.containerInfoCursorColumn },
  { id: "saved", label: EXPLORER_LABELS.containerInfoSavedColumn },
] as const;

const getSyncCursorColumns = foldableColumns(
  { id: "lane", label: EXPLORER_LABELS.containerInfoLaneColumn },
  SYNC_CURSOR_SECONDARY_COLUMNS,
);

function getSyncCursorSecondaryFields(
  cursor: SyncCursor,
): ReadonlyArray<MiniAppCompactTableField> {
  const [cursorColumn, saved] = SYNC_CURSOR_SECONDARY_COLUMNS;
  const savedField = {
    ...saved,
    text: formatMiniAppDateTime(cursor.savedAt, { emptyFallback: "-" }),
    title: cursor.savedAt ?? undefined,
  };
  if (!cursor.watermarkUpdatedAt) {
    return [
      { ...cursorColumn, text: EXPLORER_LABELS.containerInfoNoLocalCursor },
      savedField,
    ];
  }

  return [
    {
      ...cursorColumn,
      text: formatMiniAppDateTime(cursor.watermarkUpdatedAt),
      title: [cursor.watermarkUpdatedAt, cursor.watermarkId]
        .filter(Boolean)
        .join(" "),
    },
    savedField,
  ];
}

function SyncCursorCursorCell(params: { cursor: SyncCursor }) {
  const { cursor } = params;
  if (!cursor.watermarkUpdatedAt) {
    return (
      <MiniAppTableCell>
        <MiniAppStatus as="span">
          {EXPLORER_LABELS.containerInfoNoLocalCursor}
        </MiniAppStatus>
      </MiniAppTableCell>
    );
  }

  return (
    <MiniAppTableCell>
      <MiniAppTableText title={cursor.watermarkUpdatedAt}>
        {formatMiniAppDateTime(cursor.watermarkUpdatedAt)}
      </MiniAppTableText>
      <MiniAppTableText title={cursor.watermarkId ?? undefined}>
        <code>{cursor.watermarkId ? compactId(cursor.watermarkId) : ""}</code>
      </MiniAppTableText>
    </MiniAppTableCell>
  );
}

function SyncCursorRow(params: {
  compact: boolean;
  cursor: SyncCursor;
  openers: ExplorerInfoRowDetailOpeners;
}) {
  const { compact, cursor, openers } = params;
  const laneId = getSyncCursorLaneId(cursor);
  if (compact) {
    return (
      <MiniAppTableRow interactive onActivate={openers.openFromRow}>
        <MiniAppCompactTableCell
          primary={[
            {
              content: (
                <ExplorerInfoRowDetailButton
                  openers={openers}
                  text={cursor.label}
                  title={laneId}
                />
              ),
              id: "lane",
              title: laneId,
            },
          ]}
          secondary={getSyncCursorSecondaryFields(cursor)}
        />
      </MiniAppTableRow>
    );
  }

  return (
    <MiniAppTableRow interactive onActivate={openers.openFromRow}>
      <MiniAppTableCell>
        <ExplorerInfoRowDetailButton openers={openers} text={cursor.label} />
        <MiniAppTableText title={laneId}>
          <code>{laneId}</code>
        </MiniAppTableText>
      </MiniAppTableCell>
      <SyncCursorCursorCell cursor={cursor} />
      <MiniAppTableCell>
        <MiniAppTableText title={cursor.savedAt ?? undefined}>
          {formatMiniAppDateTime(cursor.savedAt, { emptyFallback: "-" })}
        </MiniAppTableText>
      </MiniAppTableCell>
    </MiniAppTableRow>
  );
}

export function ExplorerContainerInfoSyncCursorsSection(params: {
  remoteInfo: ContainerRemoteInfo;
}) {
  const { syncCursors } = params.remoteInfo;
  const { getRowDetailOpeners, openRow } = useExplorerInfoRowDetail({
    allRowsLoaded: true,
    getDetail: getSyncCursorDetail,
    getKey: getSyncCursorKey,
    rows: syncCursors,
  });
  if (openRow) {
    return openRow;
  }

  return (
    <MiniAppInfoSection
      heading={EXPLORER_LABELS.containerInfoSyncCursorsHeading}
    >
      <ExplorerInfoTable
        ariaLabel={EXPLORER_LABELS.containerInfoSyncCursorsHeading}
        getColumns={getSyncCursorColumns}
        getRowDetailOpeners={getRowDetailOpeners}
        renderRow={(cursor, compact, openers) => (
          <SyncCursorRow
            compact={compact}
            cursor={cursor}
            key={getSyncCursorKey(cursor)}
            openers={openers}
          />
        )}
        rows={syncCursors}
      />
    </MiniAppInfoSection>
  );
}
