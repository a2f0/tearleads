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

function getEffectiveAuthorIdentity(item: EditRangeItem) {
  return item.authorUserId
    ? {
        writerKeyFingerprint:
          item.authorKeyFingerprint ?? item.writerKeyFingerprint,
        writerUserId: item.authorUserId,
      }
    : item;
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
        {
          id: "author",
          label: EXPLORER_LABELS.infoRowDetailAuthorRow,
          value: getExplorerAttributionWriterLabel(
            getEffectiveAuthorIdentity(item),
            attributionUserLabelResolver,
          ),
        },
        {
          copyable: true,
          id: "authorUserId",
          label: EXPLORER_LABELS.infoRowDetailAuthorUserIdRow,
          value: item.authorUserId,
        },
        ...(item.authorDeviceLabel
          ? [
              {
                id: "authorDevice",
                label: EXPLORER_LABELS.infoRowDetailAuthorDeviceRow,
                value: item.authorDeviceLabel,
              },
            ]
          : []),
        ...(item.authorKeyFingerprint
          ? [
              {
                copyable: true,
                id: "authorKey",
                label: EXPLORER_LABELS.infoRowDetailAuthorKeyRow,
                value: item.authorKeyFingerprint,
              },
            ]
          : []),
      ]
    : [];
  const writerDeviceFields = item.writerDeviceLabel
    ? [
        {
          id: "writerDevice",
          label: EXPLORER_LABELS.infoRowDetailWriterDeviceRow,
          value: item.writerDeviceLabel,
        },
      ]
    : [];
  return {
    fields: [
      ...authorFields,
      {
        id: "writer",
        label: EXPLORER_LABELS.documentInfoEditRangeWriterColumn,
        value: getExplorerAttributionWriterLabel(
          item,
          attributionUserLabelResolver,
        ),
      },
      {
        copyable: true,
        id: "writerUserId",
        label: EXPLORER_LABELS.infoRowDetailWriterUserIdRow,
        value: item.writerUserId,
      },
      ...writerDeviceFields,
      {
        copyable: true,
        id: "writerKey",
        label: EXPLORER_LABELS.infoRowDetailWriterKeyRow,
        value: item.writerKeyFingerprint,
      },
      { ...peer, copyable: true, value: item.peerId },
      { ...range, value: getEditRangeSpan(item) },
      { ...ops, value: getEditRangeOpCount(item) },
      { ...upload, copyable: true, value: item.updateId },
      // When the server stored the upload, by its own clock, and the time
      // its writer signed, by theirs.
      {
        id: "uploadStoredAt",
        label: EXPLORER_LABELS.infoRowDetailUploadStoredRow,
        value: formatMiniAppDateTimeSeconds(item.serverCreatedAt || null, {
          emptyFallback: "-",
        }),
      },
      {
        id: "uploadSignedAt",
        label: EXPLORER_LABELS.infoRowDetailUploadSignedRow,
        value: formatMiniAppDateTimeSeconds(item.signedAt || null, {
          emptyFallback: "-",
        }),
      },
      {
        ...authority,
        value: getEditRangeAuthorityLabel(item),
      },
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
  const authorIdentity = getEffectiveAuthorIdentity(item);
  const title = getExplorerAttributionWriterTitle(
    authorIdentity,
    attributionUserLabelResolver,
  );
  const writer = {
    content: (
      <ExplorerInfoRowDetailButton
        openers={openers}
        text={getExplorerAttributionWriterLabel(
          authorIdentity,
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
