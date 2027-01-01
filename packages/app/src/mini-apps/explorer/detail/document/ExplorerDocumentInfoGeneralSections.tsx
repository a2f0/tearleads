import { APP_DOCUMENT_PROJECTOR_DEFINITIONS } from "@tearleads/app-domain/document-types/projectors";
import type { DocumentInfo } from "@tearleads/client-sdk";
import {
  getStoredDocumentTypeLabel,
  type StoredDocumentKind,
} from "@tearleads/client-sdk";
import type { ReactNode } from "react";
import {
  BlameProseView,
  humanizeBlameFieldKey,
} from "../../../../components/attribution/BlameProseView";
import {
  MiniAppCopyValue,
  MiniAppInfoSection,
  MiniAppStatus,
} from "../../../../components/mini-app/MiniAppLayout";
import {
  MiniAppKeyValueList,
  MiniAppKeyValueRow,
} from "../../../../components/mini-app/MiniAppTable";
import { formatMiniAppDateTime } from "../../../../utils/formatMiniAppDate";
import {
  EXPLORER_LABELS,
  getExplorerDocumentInfoPendingChangesLabel,
} from "../../labels";
import {
  type ExplorerAttributionUserLabelResolver,
  getExplorerAttributionWriterLabel,
  getExplorerAttributionWriterTitle,
} from "../attributionDisplay";
import { compactId } from "../compactId";
import { ExplorerInfoIdRow } from "../ExplorerInfoIdRow";
import { ExplorerDocumentInfoSyncRows } from "./ExplorerDocumentInfoSecuritySections";
import "./ExplorerDocumentInfoBlame.css";

interface ExplorerAttributionLabelParams {
  attributionUserLabelResolver?:
    | ExplorerAttributionUserLabelResolver
    | undefined;
}

/** What a row says about one writer, under that writer's name. */
function AttributionWriterRow(params: {
  children: ReactNode;
  resolver: ExplorerAttributionUserLabelResolver | undefined;
  writer: Parameters<typeof getExplorerAttributionWriterLabel>[0];
}) {
  return (
    <MiniAppKeyValueRow
      label={getExplorerAttributionWriterLabel(params.writer, params.resolver)}
      title={getExplorerAttributionWriterTitle(params.writer, params.resolver)}
    >
      {params.children}
    </MiniAppKeyValueRow>
  );
}

/** Who last wrote one value, or that nobody is known to have. */
function BlamedValueRow(params: {
  label: string;
  resolver: ExplorerAttributionUserLabelResolver | undefined;
  writer: {
    readonly writerKeyFingerprint: string | null;
    readonly writerUserId: string | null;
  } | null;
}) {
  const { resolver, writer } = params;
  return (
    <MiniAppKeyValueRow
      label={params.label}
      title={
        writer ? getExplorerAttributionWriterTitle(writer, resolver) : undefined
      }
    >
      {writer?.writerKeyFingerprint
        ? getExplorerAttributionWriterLabel(writer, resolver)
        : EXPLORER_LABELS.documentInfoCharacterBlameUnattributed}
    </MiniAppKeyValueRow>
  );
}

function getDocumentTypeLabel(documentKind: StoredDocumentKind | null): string {
  return documentKind
    ? getStoredDocumentTypeLabel(
        documentKind,
        APP_DOCUMENT_PROJECTOR_DEFINITIONS,
      )
    : "-";
}

export function ExplorerDocumentInfoGeneralSection(params: {
  containerName: string | null;
  documentInfo: DocumentInfo | null;
  localId: string;
  openWriteQueueEntryRoute?: ((entryKey: string) => void) | undefined;
}) {
  const { containerName, documentInfo, localId, openWriteQueueEntryRoute } =
    params;
  const local = documentInfo?.local;
  const pendingChanges = local
    ? getExplorerDocumentInfoPendingChangesLabel({
        pendingAttachmentByteLength: local.pendingAttachmentByteLength,
        pendingAttachmentCount: local.pendingAttachmentCount,
        pendingUpdateCount: local.pendingUpdateCount,
      })
    : "-";

  return (
    <MiniAppInfoSection heading={EXPLORER_LABELS.documentInfoGeneralHeading}>
      <MiniAppKeyValueList>
        <ExplorerInfoIdRow
          label={EXPLORER_LABELS.documentInfoIdRow}
          value={localId}
        />
        <ExplorerInfoIdRow
          label={EXPLORER_LABELS.documentInfoDocumentIdRow}
          value={local?.documentId}
        />
        <MiniAppKeyValueRow label={EXPLORER_LABELS.documentInfoTypeRow}>
          {getDocumentTypeLabel(local?.documentKind ?? null)}
        </MiniAppKeyValueRow>
        <MiniAppKeyValueRow
          label={EXPLORER_LABELS.documentInfoContainerRow}
          title={containerName === null ? undefined : local?.containerId}
        >
          {containerName ?? (
            <MiniAppCopyValue
              display={compactId(local?.containerId)}
              label={EXPLORER_LABELS.documentInfoContainerRow}
              value={local?.containerId}
            />
          )}
        </MiniAppKeyValueRow>
        <MiniAppKeyValueRow
          label={EXPLORER_LABELS.documentInfoUpdatedRow}
          title={local?.updatedAt}
        >
          {formatMiniAppDateTime(local?.updatedAt ?? null, {
            emptyFallback: "-",
          })}
        </MiniAppKeyValueRow>
        <MiniAppKeyValueRow
          label={EXPLORER_LABELS.documentInfoPendingChangesRow}
        >
          {pendingChanges}
        </MiniAppKeyValueRow>
        <ExplorerDocumentInfoSyncRows
          local={local}
          localId={localId}
          openWriteQueueEntryRoute={openWriteQueueEntryRoute}
        />
      </MiniAppKeyValueList>
    </MiniAppInfoSection>
  );
}

function formatContributorOps(contributor: { opCount: number }): string {
  return `${contributor.opCount} ${
    contributor.opCount === 1
      ? EXPLORER_LABELS.documentInfoContributorOpSingular
      : EXPLORER_LABELS.documentInfoContributorOpPlural
  }`;
}

export function ExplorerDocumentInfoContributorsSection(
  params: ExplorerAttributionLabelParams & {
    documentInfo: DocumentInfo | null;
  },
) {
  if (!params.documentInfo) {
    return null;
  }
  const attribution = params.documentInfo.attribution;
  if (!attribution) {
    return (
      <MiniAppInfoSection
        heading={EXPLORER_LABELS.documentInfoContributorsHeading}
      >
        <MiniAppStatus tone="error">
          {EXPLORER_LABELS.documentInfoAttributionUnavailable}
        </MiniAppStatus>
      </MiniAppInfoSection>
    );
  }
  const contributors = attribution.contributors;
  return (
    <MiniAppInfoSection
      heading={EXPLORER_LABELS.documentInfoContributorsHeading}
    >
      {contributors.length === 0 ? (
        <MiniAppStatus>
          {EXPLORER_LABELS.documentInfoNoContributors}
        </MiniAppStatus>
      ) : (
        <MiniAppKeyValueList>
          {contributors.map((contributor) => (
            <AttributionWriterRow
              key={`${contributor.writerUserId}:${contributor.writerKeyFingerprint}`}
              resolver={params.attributionUserLabelResolver}
              writer={contributor}
            >
              {formatContributorOps(contributor)}
            </AttributionWriterRow>
          ))}
        </MiniAppKeyValueList>
      )}
    </MiniAppInfoSection>
  );
}

function formatCharacterCount(count: number): string {
  return `${count} ${
    count === 1
      ? EXPLORER_LABELS.documentInfoCharacterBlameCharacterSingular
      : EXPLORER_LABELS.documentInfoCharacterBlameCharacterPlural
  }`;
}

export function ExplorerDocumentInfoCharacterBlameSection(
  params: ExplorerAttributionLabelParams & {
    documentInfo: DocumentInfo | null;
  },
) {
  const blame = params.documentInfo?.attribution?.characterBlame;
  // Per-writer authorship of the CURRENT text — the live-character counterpart to
  // the Contributors op-count rollup. Hidden when blame could not be computed (no
  // local snapshot, too large to scan, or unreadable) or the document is empty.
  // A document whose characters are all still unattributed (e.g. local edits the
  // attribution feed has not caught up to) keeps the section, surfacing that count.
  if (
    !blame ||
    (blame.writers.length === 0 && blame.unattributedCharacterCount === 0)
  ) {
    return null;
  }
  return (
    <MiniAppInfoSection
      heading={EXPLORER_LABELS.documentInfoCharacterBlameHeading}
    >
      <MiniAppKeyValueList>
        {blame.writers.map((writer) => (
          <AttributionWriterRow
            key={`${writer.writerUserId}:${writer.writerKeyFingerprint}`}
            resolver={params.attributionUserLabelResolver}
            writer={writer}
          >
            {formatCharacterCount(writer.characterCount)}
          </AttributionWriterRow>
        ))}
        {blame.unattributedCharacterCount > 0 ? (
          <MiniAppKeyValueRow
            label={EXPLORER_LABELS.documentInfoCharacterBlameUnattributed}
          >
            {formatCharacterCount(blame.unattributedCharacterCount)}
          </MiniAppKeyValueRow>
        ) : null}
      </MiniAppKeyValueList>
    </MiniAppInfoSection>
  );
}

export function ExplorerDocumentInfoBlameSection(
  params: ExplorerAttributionLabelParams & {
    documentInfo: DocumentInfo | null;
  },
) {
  const ranges = params.documentInfo?.attribution?.blameRanges;
  if (!ranges || ranges.length === 0) {
    return null;
  }
  return (
    <MiniAppInfoSection heading={EXPLORER_LABELS.documentInfoBlameHeading}>
      <BlameProseView
        proseClassName="explorer-blame-prose"
        ranges={ranges}
        renderWriterLabel={(writer) =>
          getExplorerAttributionWriterLabel(
            writer,
            params.attributionUserLabelResolver,
          )
        }
        renderWriterTitle={(writer) =>
          getExplorerAttributionWriterTitle(
            writer,
            params.attributionUserLabelResolver,
          ) ?? `${writer.writerUserId} · ${writer.writerKeyFingerprint}`
        }
        unattributedLabel={
          EXPLORER_LABELS.documentInfoCharacterBlameUnattributed
        }
        unattributedTitle={EXPLORER_LABELS.documentInfoBlameUnattributedTitle}
      />
    </MiniAppInfoSection>
  );
}

export function ExplorerDocumentInfoFieldBlameSection(
  params: ExplorerAttributionLabelParams & {
    documentInfo: DocumentInfo | null;
  },
) {
  const fieldBlame = params.documentInfo?.attribution?.fieldBlame;
  if (!fieldBlame || fieldBlame.length === 0) {
    return null;
  }
  return (
    <MiniAppInfoSection heading={EXPLORER_LABELS.documentInfoFieldBlameHeading}>
      <MiniAppKeyValueList>
        {fieldBlame.map((field) => (
          <BlamedValueRow
            key={field.fieldKey}
            label={humanizeBlameFieldKey(field.fieldKey)}
            resolver={params.attributionUserLabelResolver}
            writer={field}
          />
        ))}
      </MiniAppKeyValueList>
    </MiniAppInfoSection>
  );
}

export function ExplorerDocumentInfoRowBlameSection(
  params: ExplorerAttributionLabelParams & {
    documentInfo: DocumentInfo | null;
  },
) {
  const rowBlame = params.documentInfo?.attribution?.rowBlame;
  if (!rowBlame || rowBlame.length === 0) {
    return null;
  }
  const resolver = params.attributionUserLabelResolver;

  return (
    <MiniAppInfoSection heading={EXPLORER_LABELS.documentInfoRowBlameHeading}>
      <MiniAppKeyValueList>
        {rowBlame.map((row) => {
          const rowPrefix = compactId(row.rowId);
          return [
            <BlamedValueRow
              key={`${row.rowId}:created`}
              label={`${rowPrefix} · ${EXPLORER_LABELS.documentInfoRowBlameCreated}`}
              resolver={resolver}
              writer={row.createdBy}
            />,
            <BlamedValueRow
              key={`${row.rowId}:updated`}
              label={`${rowPrefix} · ${EXPLORER_LABELS.documentInfoRowBlameUpdated}`}
              resolver={resolver}
              writer={row.updatedBy}
            />,
            ...row.fieldBlame.map((cell) => (
              <BlamedValueRow
                key={`${row.rowId}:cell:${cell.fieldKey}`}
                label={`${rowPrefix} · ${humanizeBlameFieldKey(cell.fieldKey)}`}
                resolver={resolver}
                writer={cell}
              />
            )),
          ];
        })}
      </MiniAppKeyValueList>
    </MiniAppInfoSection>
  );
}
