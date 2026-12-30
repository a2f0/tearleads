import type { DocumentInfo } from "@tearleads/client-sdk";
import {
  MiniAppInfoSection,
  MiniAppStatus,
} from "../../../../components/mini-app/MiniAppLayout";
import {
  MiniAppCompactTableCell,
  type MiniAppCompactTableField,
  MiniAppCompactTableHeader,
  MiniAppKeyValueList,
  MiniAppKeyValueRow,
  MiniAppTableActionButton,
  MiniAppTableCell,
  type MiniAppTableColumn,
  MiniAppTableRow,
  MiniAppTableText,
} from "../../../../components/mini-app/MiniAppTable";
import { formatMiniAppDateTime } from "../../../../utils/formatMiniAppDate";
import { EXPLORER_LABELS } from "../../labels";
import {
  type ExplorerAttributionUserLabelResolver,
  formatExplorerAttachmentEventAction,
  formatExplorerVerifiedActor,
} from "../attributionDisplay";
import { compactId } from "../compactId";
import {
  ExplorerInfoRowDetailButton,
  type ExplorerInfoRowDetailOpeners,
  useExplorerInfoRowDetail,
} from "../row-detail/ExplorerInfoRowDetail";
import { ExplorerInfoTable } from "../row-detail/ExplorerInfoTable";
import {
  type AttachmentDisplayRow,
  getAttachmentDetail,
  getExplorerDocumentInfoAttachmentRows,
  getLocalAttachmentDisplayRow,
  getRemoteAttachmentDisplayRow,
  type OpenBlobBrowserRoute,
} from "./explorerDocumentInfoAttachmentRows";

/**
 * The folded row's muted second line: State · Size · Time as one joined field,
 * since each value is self-describing and three equal-width fields would each
 * truncate on a phone. Shared by the header label and the body text.
 */
const ATTACHMENT_SECONDARY_COLUMNS = [
  EXPLORER_LABELS.documentInfoAttachmentKindColumn,
  EXPLORER_LABELS.documentInfoAttachmentSizeColumn,
  EXPLORER_LABELS.documentInfoAttachmentTimeColumn,
] as const;

const ATTACHMENT_SECONDARY_SEPARATOR = " · ";

const ATTACHMENT_SECONDARY_LABEL = ATTACHMENT_SECONDARY_COLUMNS.join(
  ATTACHMENT_SECONDARY_SEPARATOR,
);

/**
 * Folded, the name leads over State · Size · Time. Unfolded, the six columns
 * stay in their original order. Either way the name opens the row's detail,
 * which holds the slot and blob ids a folded row has no room for.
 */
function getAttachmentColumns(
  compact: boolean,
): ReadonlyArray<MiniAppTableColumn> {
  if (compact) {
    return [
      {
        header: (
          <MiniAppCompactTableHeader
            primary={[
              {
                id: "name",
                text: EXPLORER_LABELS.documentInfoAttachmentNameColumn,
              },
            ]}
            secondary={[{ id: "details", text: ATTACHMENT_SECONDARY_LABEL }]}
          />
        ),
        id: "summary",
      },
    ];
  }

  return [
    { header: EXPLORER_LABELS.documentInfoAttachmentKindColumn, id: "kind" },
    { header: EXPLORER_LABELS.documentInfoAttachmentSlotColumn, id: "slot" },
    { header: EXPLORER_LABELS.documentInfoAttachmentBlobColumn, id: "blob" },
    { header: EXPLORER_LABELS.documentInfoAttachmentNameColumn, id: "name" },
    { header: EXPLORER_LABELS.documentInfoAttachmentSizeColumn, id: "size" },
    { header: EXPLORER_LABELS.documentInfoAttachmentTimeColumn, id: "time" },
  ];
}

function getAttachmentDetailKey(row: AttachmentDisplayRow): string {
  return row.detailKey;
}

function AttachmentBlobButton(params: { row: AttachmentDisplayRow }) {
  const { blob } = params.row;
  return (
    <MiniAppTableActionButton disabled={blob.disabled} onClick={blob.open}>
      <MiniAppTableText>{blob.label}</MiniAppTableText>
    </MiniAppTableActionButton>
  );
}

function AttachmentNameButton(params: {
  openers: ExplorerInfoRowDetailOpeners;
  row: AttachmentDisplayRow;
}) {
  return (
    <ExplorerInfoRowDetailButton
      openers={params.openers}
      text={params.row.name.text}
      title={params.row.name.title}
    />
  );
}

function getAttachmentSecondaryField(
  row: AttachmentDisplayRow,
): MiniAppCompactTableField {
  const title = [row.kind.title, row.time.title].filter(Boolean).join(" ");
  return {
    id: "details",
    label: ATTACHMENT_SECONDARY_LABEL,
    text: [row.kind.text, row.size, row.time.text].join(
      ATTACHMENT_SECONDARY_SEPARATOR,
    ),
    title: title || undefined,
  };
}

function AttachmentRow(params: {
  compact: boolean;
  openers: ExplorerInfoRowDetailOpeners;
  row: AttachmentDisplayRow;
}) {
  const { compact, openers, row } = params;
  if (compact) {
    return (
      <MiniAppTableRow interactive onActivate={openers.openFromRow}>
        <MiniAppCompactTableCell
          primary={[
            {
              content: <AttachmentNameButton openers={openers} row={row} />,
              id: "name",
              title: row.name.title,
            },
          ]}
          secondary={[getAttachmentSecondaryField(row)]}
        />
      </MiniAppTableRow>
    );
  }

  return (
    <MiniAppTableRow interactive onActivate={openers.openFromRow}>
      <MiniAppTableCell>
        <MiniAppTableText title={row.kind.title}>
          {row.kind.text}
        </MiniAppTableText>
      </MiniAppTableCell>
      <MiniAppTableCell>
        <MiniAppTableText title={row.slot.title}>
          {row.slot.text}
        </MiniAppTableText>
      </MiniAppTableCell>
      <MiniAppTableCell title={row.blob.title}>
        <AttachmentBlobButton row={row} />
      </MiniAppTableCell>
      <MiniAppTableCell>
        <AttachmentNameButton openers={openers} row={row} />
      </MiniAppTableCell>
      <MiniAppTableCell>
        <MiniAppTableText>{row.size}</MiniAppTableText>
      </MiniAppTableCell>
      <MiniAppTableCell>
        <MiniAppTableText title={row.time.title}>
          {row.time.text}
        </MiniAppTableText>
      </MiniAppTableCell>
    </MiniAppTableRow>
  );
}

function AttachmentsTable(params: {
  getRowDetailOpeners: (
    row: AttachmentDisplayRow,
  ) => ExplorerInfoRowDetailOpeners;
  rows: ReadonlyArray<AttachmentDisplayRow>;
}) {
  return (
    <ExplorerInfoTable
      ariaLabel={EXPLORER_LABELS.documentInfoAttachmentsHeading}
      getColumns={getAttachmentColumns}
      getRowDetailOpeners={params.getRowDetailOpeners}
      renderRow={(row, compact, openers) => (
        <AttachmentRow
          compact={compact}
          key={row.key}
          openers={openers}
          row={row}
        />
      )}
      rows={params.rows}
    />
  );
}

/**
 * Whether the server has nothing of the document. Until this device's own
 * record of it is read, its info has no document id either, nor any date.
 */
function isNeverUploaded(local: DocumentInfo["local"]): boolean {
  return local.updatedAt !== null && local.documentId === null;
}

function DocumentAttachmentHistorySection(params: {
  attributionUserLabelResolver?:
    | ExplorerAttributionUserLabelResolver
    | undefined;
  events: NonNullable<
    NonNullable<DocumentInfo["attribution"]>["attachmentEvents"]
  >;
}) {
  if (params.events.length === 0) return null;
  return (
    <MiniAppInfoSection
      heading={EXPLORER_LABELS.documentInfoAttachmentHistoryHeading}
    >
      <MiniAppStatus>
        {EXPLORER_LABELS.documentInfoAttachmentHistoryHint}
      </MiniAppStatus>
      <MiniAppKeyValueList>
        {params.events.map((event) => {
          const action = formatExplorerAttachmentEventAction(event, {
            bound: EXPLORER_LABELS.blobBrowserProvenanceActionBound,
            detached: EXPLORER_LABELS.blobBrowserProvenanceActionDetached,
            replaced: EXPLORER_LABELS.blobBrowserProvenanceActionReplaced,
          });
          const binder = formatExplorerVerifiedActor(
            {
              deviceId: event.binderDeviceId,
              deviceLabel: event.binderDeviceLabel,
              keyFingerprint: event.binderKeyFingerprint,
              userId: event.binderUserId,
            },
            params.attributionUserLabelResolver,
          );
          const uploader = event.uploaderUserId
            ? formatExplorerVerifiedActor(
                {
                  deviceId: event.uploaderDeviceId,
                  deviceLabel: event.uploaderDeviceLabel,
                  keyFingerprint: event.uploaderKeyFingerprint,
                  userId: event.uploaderUserId,
                },
                params.attributionUserLabelResolver,
              )
            : null;
          const summaryParts = [
            compactId(event.blobId),
            binder.label
              ? `${EXPLORER_LABELS.blobBrowserProvenanceBoundByPrefix} ${binder.label}`
              : null,
            uploader?.label
              ? `${EXPLORER_LABELS.blobBrowserProvenanceUploadedByPrefix} ${uploader.label}`
              : null,
            formatMiniAppDateTime(event.binderSignedAt, { emptyFallback: "" }),
          ].filter((part): part is string => Boolean(part));
          return (
            <MiniAppKeyValueRow
              key={event.eventHash}
              label={`${action} · ${compactId(event.slotId)}`}
              title={
                [binder.title, uploader?.title, event.binderSignedAt]
                  .filter(Boolean)
                  .join(" | ") || undefined
              }
            >
              {summaryParts.join(" · ")}
            </MiniAppKeyValueRow>
          );
        })}
      </MiniAppKeyValueList>
    </MiniAppInfoSection>
  );
}

export function ExplorerDocumentInfoAttachmentsSection(params: {
  attributionUserLabelResolver?:
    | ExplorerAttributionUserLabelResolver
    | undefined;
  documentInfo: DocumentInfo;
  openBlobBrowserRoute: OpenBlobBrowserRoute;
}) {
  const { attachments, attribution, local, remoteInfo } = params.documentInfo;
  const remoteBindings = remoteInfo?.activeAttachmentBindings ?? [];
  const { localRows, remoteRows } = getExplorerDocumentInfoAttachmentRows({
    attachments,
    remoteBindings,
  });
  const rows = [
    ...localRows.map((row) =>
      getLocalAttachmentDisplayRow(
        row,
        params.openBlobBrowserRoute,
        params.attributionUserLabelResolver,
      ),
    ),
    ...remoteRows.map((row) =>
      getRemoteAttachmentDisplayRow(
        row,
        params.openBlobBrowserRoute,
        params.attributionUserLabelResolver,
      ),
    ),
  ];
  const { getRowDetailOpeners, openRow, openRowStatus } =
    useExplorerInfoRowDetail({
      // Offline, what only the server has is not among the rows.
      allRowsLoaded: remoteInfo != null || isNeverUploaded(local),
      getDetail: getAttachmentDetail,
      getKey: getAttachmentDetailKey,
      rows,
    });
  if (openRow) {
    return openRow;
  }

  return (
    <>
      <MiniAppInfoSection
        heading={EXPLORER_LABELS.documentInfoAttachmentsHeading}
      >
        {openRowStatus}
        {rows.length === 0 ? (
          <MiniAppStatus>
            {EXPLORER_LABELS.documentInfoNoAttachments}
          </MiniAppStatus>
        ) : (
          <AttachmentsTable
            getRowDetailOpeners={getRowDetailOpeners}
            rows={rows}
          />
        )}
      </MiniAppInfoSection>
      <DocumentAttachmentHistorySection
        attributionUserLabelResolver={params.attributionUserLabelResolver}
        events={attribution?.attachmentEvents ?? []}
      />
    </>
  );
}
