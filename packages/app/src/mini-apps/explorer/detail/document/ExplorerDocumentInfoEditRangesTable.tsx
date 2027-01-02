import type { DocumentVerifiedAttributionSpan } from "@tearleads/client-sdk";
import {
  MiniAppCompactTableCell,
  type MiniAppCompactTableField,
  MiniAppCompactTableHeader,
  MiniAppTableCell,
  type MiniAppTableColumn,
  MiniAppTableRow,
  MiniAppTableText,
} from "../../../../components/mini-app/MiniAppTable";
import { formatMiniAppDateTimeSeconds } from "../../../../utils/formatMiniAppDate";
import { EXPLORER_LABELS } from "../../labels";
import {
  type ExplorerAttributionUserLabelResolver,
  getExplorerAttributionWriterLabel,
  getExplorerAttributionWriterTitle,
} from "../attributionDisplay";
import { compactId } from "../compactId";
import {
  type ExplorerInfoRowDetail,
  ExplorerInfoRowDetailButton,
  type ExplorerInfoRowDetailOpeners,
  rowDetailId,
  rowDetailText,
} from "../row-detail/ExplorerInfoRowDetail";
import { ExplorerInfoTable } from "../row-detail/ExplorerInfoTable";

export type EditRangeItem = DocumentVerifiedAttributionSpan;

export function getEditRangeKey(item: EditRangeItem): string {
  return `${item.updateId}:${item.peerId}:${item.startCounter}:${item.endCounter}`;
}

function getEditRangeAuthorityLabel(item: EditRangeItem): string {
  switch (item.authorityKind) {
    case "authored":
      return EXPLORER_LABELS.documentInfoEditRangeAuthorityAuthored;
    case "relayed":
      return EXPLORER_LABELS.documentInfoEditRangeAuthorityRelayed;
    case "local_uncommitted":
      return EXPLORER_LABELS.documentInfoEditRangeAuthorityLocalUncommitted;
    default:
      return EXPLORER_LABELS.documentInfoEditRangeAuthorityDirect;
  }
}

function getClaimedAuthorIdentity(item: EditRangeItem) {
  return {
    writerKeyFingerprint:
      item.authorKeyFingerprint ?? item.writerKeyFingerprint,
    writerUserId: item.authorUserId ?? item.writerUserId,
  };
}

/**
 * Every column after Writer, in order. Unfolded they are the table's columns;
 * folded they share the muted second line under the writer.
 */
const EDIT_RANGE_SECONDARY_COLUMNS = [
  { id: "peer", label: EXPLORER_LABELS.documentInfoEditRangePeerColumn },
  { id: "range", label: EXPLORER_LABELS.documentInfoEditRangeRangeColumn },
  { id: "ops", label: EXPLORER_LABELS.documentInfoEditRangeOpsColumn },
  { id: "upload", label: EXPLORER_LABELS.documentInfoEditRangeUploadColumn },
  {
    id: "authority",
    label: EXPLORER_LABELS.documentInfoEditRangeAuthorityColumn,
  },
] as const;

function getEditRangeSpan(item: EditRangeItem): string {
  return `${item.startCounter}–${item.endCounter}`;
}

function getEditRangeOpCount(item: EditRangeItem): string {
  return String(item.endCounter - item.startCounter);
}

function getEditRangeColumns(
  compact: boolean,
): ReadonlyArray<MiniAppTableColumn> {
  const writer = {
    id: "writer",
    text: EXPLORER_LABELS.documentInfoEditRangeWriterColumn,
  };
  if (compact) {
    return [
      {
        header: (
          <MiniAppCompactTableHeader
            primary={[writer]}
            secondary={EDIT_RANGE_SECONDARY_COLUMNS.map((column) => ({
              id: column.id,
              text: column.label,
            }))}
          />
        ),
        id: "summary",
      },
    ];
  }

  return [
    { header: writer.text, id: writer.id },
    ...EDIT_RANGE_SECONDARY_COLUMNS.map((column) => ({
      header: column.label,
      id: column.id,
    })),
  ];
}

function getEditRangeSecondaryFields(
  item: EditRangeItem,
): ReadonlyArray<MiniAppCompactTableField> {
  const [peer, range, ops, upload, authority] = EDIT_RANGE_SECONDARY_COLUMNS;
  return [
    { ...peer, text: compactId(item.peerId), title: item.peerId },
    { ...range, text: getEditRangeSpan(item) },
    { ...ops, text: getEditRangeOpCount(item) },
    { ...upload, text: compactId(item.updateId), title: item.updateId },
    { ...authority, text: getEditRangeAuthorityLabel(item) },
  ];
}

export function getEditRangeDetail(
  item: EditRangeItem,
  attributionUserLabelResolver:
    | ExplorerAttributionUserLabelResolver
    | undefined,
): ExplorerInfoRowDetail {
  const [peer, range, ops, upload, authority] = EDIT_RANGE_SECONDARY_COLUMNS;
  const authorFields = item.authorUserId
    ? [
        rowDetailText(
          EXPLORER_LABELS.infoRowDetailAuthorRow,
          getExplorerAttributionWriterLabel(
            getClaimedAuthorIdentity(item),
            attributionUserLabelResolver,
          ),
        ),
        rowDetailId(
          EXPLORER_LABELS.infoRowDetailAuthorUserIdRow,
          item.authorUserId,
        ),
        ...(item.authorDeviceLabel
          ? [
              rowDetailText(
                EXPLORER_LABELS.infoRowDetailAuthorDeviceRow,
                item.authorDeviceLabel,
              ),
            ]
          : []),
        ...(item.authorKeyFingerprint
          ? [
              rowDetailId(
                EXPLORER_LABELS.infoRowDetailAuthorKeyRow,
                item.authorKeyFingerprint,
              ),
            ]
          : []),
      ]
    : [];
  const writerDeviceFields = item.writerDeviceLabel
    ? [
        rowDetailText(
          EXPLORER_LABELS.infoRowDetailWriterDeviceRow,
          item.writerDeviceLabel,
        ),
      ]
    : [];
  return {
    fields: [
      ...authorFields,
      rowDetailText(
        EXPLORER_LABELS.documentInfoEditRangeWriterColumn,
        getExplorerAttributionWriterLabel(item, attributionUserLabelResolver),
      ),
      rowDetailId(
        EXPLORER_LABELS.infoRowDetailWriterUserIdRow,
        item.writerUserId,
      ),
      ...writerDeviceFields,
      rowDetailId(
        EXPLORER_LABELS.infoRowDetailWriterKeyRow,
        item.writerKeyFingerprint,
      ),
      rowDetailId(peer.label, item.peerId),
      rowDetailText(range.label, getEditRangeSpan(item)),
      rowDetailText(ops.label, getEditRangeOpCount(item)),
      rowDetailId(upload.label, item.updateId),
      // When the server stored the upload, by its own clock, and the time
      // its writer signed, by theirs.
      rowDetailText(
        EXPLORER_LABELS.infoRowDetailUploadStoredRow,
        formatMiniAppDateTimeSeconds(item.serverCreatedAt || null, {
          emptyFallback: "-",
        }),
      ),
      rowDetailText(
        EXPLORER_LABELS.infoRowDetailUploadSignedRow,
        formatMiniAppDateTimeSeconds(item.signedAt || null, {
          emptyFallback: "-",
        }),
      ),
      rowDetailText(authority.label, getEditRangeAuthorityLabel(item)),
    ],
    title: EXPLORER_LABELS.infoRowDetailEditRangeTitle,
  };
}

function EditRangeRow(params: {
  attributionUserLabelResolver:
    | ExplorerAttributionUserLabelResolver
    | undefined;
  compact: boolean;
  item: EditRangeItem;
  openers: ExplorerInfoRowDetailOpeners;
}) {
  const { attributionUserLabelResolver, compact, item, openers } = params;
  const title = getExplorerAttributionWriterTitle(
    item,
    attributionUserLabelResolver,
  );
  const writer = {
    content: (
      <ExplorerInfoRowDetailButton
        openers={openers}
        text={getExplorerAttributionWriterLabel(
          item,
          attributionUserLabelResolver,
        )}
        title={title}
      />
    ),
    id: "writer",
    title,
  };
  const secondary = getEditRangeSecondaryFields(item);

  return (
    <MiniAppTableRow interactive onActivate={openers.openFromRow}>
      {compact ? (
        <MiniAppCompactTableCell primary={[writer]} secondary={secondary} />
      ) : (
        <>
          <MiniAppTableCell>{writer.content}</MiniAppTableCell>
          {secondary.map((field) => (
            <MiniAppTableCell key={field.id}>
              <MiniAppTableText title={field.title}>
                {field.text}
              </MiniAppTableText>
            </MiniAppTableCell>
          ))}
        </>
      )}
    </MiniAppTableRow>
  );
}

export function EditRangesTable(params: {
  attributionUserLabelResolver?:
    | ExplorerAttributionUserLabelResolver
    | undefined;
  getRowDetailOpeners: (item: EditRangeItem) => ExplorerInfoRowDetailOpeners;
  items: ReadonlyArray<EditRangeItem>;
}) {
  return (
    <ExplorerInfoTable
      ariaLabel={EXPLORER_LABELS.documentInfoEditRangesHeading}
      getColumns={getEditRangeColumns}
      getRowDetailOpeners={params.getRowDetailOpeners}
      renderRow={(item, compact, openers) => (
        <EditRangeRow
          attributionUserLabelResolver={params.attributionUserLabelResolver}
          compact={compact}
          item={item}
          key={getEditRangeKey(item)}
          openers={openers}
        />
      )}
      rows={params.items}
    />
  );
}
