import type { DocumentInfo } from "@tearleads/client-sdk";
import { formatByteLength } from "../../../../utils/formatByteLength";
import { formatMiniAppDateTime } from "../../../../utils/formatMiniAppDate";
import {
  EXPLORER_LABELS,
  getExplorerDocumentInfoAttachmentKindLabel,
} from "../../labels";
import {
  type ExplorerAttributionUserLabelResolver,
  formatExplorerVerifiedDevice,
  getExplorerAttributionWriterLabel,
} from "../attributionDisplay";
import { compactId } from "../compactId";
import {
  type ExplorerInfoRowDetail,
  type ExplorerInfoRowDetailField,
  formatExplorerInfoRowDetailTime,
} from "../row-detail/ExplorerInfoRowDetail";

export type OpenBlobBrowserRoute = (input?: {
  blobId?: string | null | undefined;
  storageKey?: string | null | undefined;
}) => void;

type DocumentInfoAttachment = DocumentInfo["attachments"][number];
type DocumentInfoRemoteAttachmentBinding = NonNullable<
  DocumentInfo["remoteInfo"]
>["activeAttachmentBindings"][number];

interface LocalDocumentInfoAttachmentRow {
  attachment: DocumentInfoAttachment;
  remoteBinding: DocumentInfoRemoteAttachmentBinding | null;
  state: "local" | "local-remote" | "pending";
}

interface RemoteDocumentInfoAttachmentRow {
  binding: DocumentInfoRemoteAttachmentBinding;
  state: "remote";
}

function getAttachmentRemoteBindingKey(input: {
  blobId: string | null;
  slotId: string;
}): string | null {
  return input.blobId ? `${input.slotId}\u0000${input.blobId}` : null;
}

export function getExplorerDocumentInfoAttachmentRows(input: {
  attachments: ReadonlyArray<DocumentInfoAttachment>;
  remoteBindings: ReadonlyArray<DocumentInfoRemoteAttachmentBinding>;
}): {
  localRows: LocalDocumentInfoAttachmentRow[];
  remoteRows: RemoteDocumentInfoAttachmentRow[];
} {
  const matchedRemoteBindingIds = new Set<string>();
  const remoteBindingsByKey = new Map<
    string,
    DocumentInfoRemoteAttachmentBinding[]
  >();

  for (const binding of input.remoteBindings) {
    const key = getAttachmentRemoteBindingKey(binding);
    if (key) {
      const bindings = remoteBindingsByKey.get(key);
      if (bindings) {
        bindings.push(binding);
      } else {
        remoteBindingsByKey.set(key, [binding]);
      }
    }
  }

  const localRows = input.attachments.map(
    (attachment): LocalDocumentInfoAttachmentRow => {
      const key =
        attachment.attachmentKind === "local"
          ? getAttachmentRemoteBindingKey(attachment)
          : null;
      const bindings = key ? remoteBindingsByKey.get(key) : null;
      const remoteBinding = bindings?.shift() ?? null;
      if (remoteBinding) {
        matchedRemoteBindingIds.add(remoteBinding.bindingId);
      }

      return {
        attachment,
        remoteBinding,
        state: remoteBinding ? "local-remote" : attachment.attachmentKind,
      };
    },
  );

  return {
    localRows,
    remoteRows: input.remoteBindings
      .filter((binding) => !matchedRemoteBindingIds.has(binding.bindingId))
      .map((binding) => ({ binding, state: "remote" })),
  };
}

export interface AttachmentProvenanceSummary {
  readonly binderLabel: string | null;
  readonly binderDevice: string | null;
  readonly binderSignedAt: string | null;
  readonly previousBindingId: string | null;
  readonly uploaderLabel: string | null;
  readonly uploaderDevice: string | null;
  readonly uploaderSignedAt: string | null;
}

/** One attachment row as shown, whichever side (local or remote) it came from. */
export interface AttachmentDisplayRow {
  bindingId: string | null;
  /** Names the row in a route. Unlike `key`, it stays as the row uploads. */
  detailKey: string;
  blob: {
    disabled: boolean;
    label: string;
    open: () => void;
    title?: string | undefined;
  };
  key: string;
  kind: { text: string; title?: string | undefined };
  name: { text: string; title: string };
  provenance: AttachmentProvenanceSummary | null;
  size: string;
  slot: { text: string; title: string };
  storageKey: string | null;
  time: { text: string; title?: string | undefined };
}

function buildAttachmentProvenance(
  input: {
    readonly binderDeviceId?: string | null | undefined;
    readonly binderDeviceLabel?: string | null | undefined;
    readonly binderKeyFingerprint?: string | null | undefined;
    readonly binderSignedAt?: string | null | undefined;
    readonly binderUserId?: string | null | undefined;
    readonly previousBindingId?: string | null | undefined;
    readonly uploaderDeviceId?: string | null | undefined;
    readonly uploaderDeviceLabel?: string | null | undefined;
    readonly uploaderKeyFingerprint?: string | null | undefined;
    readonly uploaderSignedAt?: string | null | undefined;
    readonly uploaderUserId?: string | null | undefined;
  },
  resolveUserLabel?: ExplorerAttributionUserLabelResolver | undefined,
): AttachmentProvenanceSummary | null {
  const binderLabel =
    input.binderUserId || input.binderKeyFingerprint
      ? getExplorerAttributionWriterLabel(
          {
            writerKeyFingerprint: input.binderKeyFingerprint,
            writerUserId: input.binderUserId,
          },
          resolveUserLabel,
        ) || null
      : null;
  const uploaderLabel =
    input.uploaderUserId || input.uploaderKeyFingerprint
      ? getExplorerAttributionWriterLabel(
          {
            writerKeyFingerprint: input.uploaderKeyFingerprint,
            writerUserId: input.uploaderUserId,
          },
          resolveUserLabel,
        ) || null
      : null;
  const binderDevice = formatExplorerVerifiedDevice(
    input.binderDeviceLabel,
    input.binderDeviceId,
  );
  const uploaderDevice = formatExplorerVerifiedDevice(
    input.uploaderDeviceLabel,
    input.uploaderDeviceId,
  );
  const previousBindingId = input.previousBindingId ?? null;
  const binderSignedAt = input.binderSignedAt ?? null;
  const uploaderSignedAt = input.uploaderSignedAt ?? null;
  if (
    !binderLabel &&
    !binderDevice &&
    !binderSignedAt &&
    !previousBindingId &&
    !uploaderLabel &&
    !uploaderDevice &&
    !uploaderSignedAt
  ) {
    return null;
  }
  return {
    binderDevice,
    binderLabel,
    binderSignedAt,
    previousBindingId,
    uploaderDevice,
    uploaderLabel,
    uploaderSignedAt,
  };
}

function mergeLocalAttachmentProvenance(
  attachment: DocumentInfoAttachment,
  remoteBinding: DocumentInfoRemoteAttachmentBinding | null,
  resolveUserLabel?: ExplorerAttributionUserLabelResolver | undefined,
): AttachmentProvenanceSummary | null {
  return buildAttachmentProvenance(
    {
      binderDeviceId:
        attachment.binderDeviceId ?? remoteBinding?.binderDeviceId,
      binderDeviceLabel: attachment.binderDeviceLabel,
      binderKeyFingerprint:
        attachment.binderKeyFingerprint ?? remoteBinding?.binderKeyFingerprint,
      binderSignedAt:
        attachment.binderSignedAt ?? remoteBinding?.binderSignedAt,
      binderUserId: attachment.binderUserId ?? remoteBinding?.binderUserId,
      previousBindingId:
        attachment.previousBindingId ?? remoteBinding?.previousBindingId,
      uploaderDeviceId:
        attachment.uploaderDeviceId ?? remoteBinding?.uploaderDeviceId,
      uploaderDeviceLabel: attachment.uploaderDeviceLabel,
      uploaderKeyFingerprint:
        attachment.uploaderKeyFingerprint ??
        remoteBinding?.uploaderKeyFingerprint,
      uploaderSignedAt:
        attachment.uploaderSignedAt ?? remoteBinding?.uploaderSignedAt,
      uploaderUserId:
        attachment.uploaderUserId ?? remoteBinding?.uploaderUserId,
    },
    resolveUserLabel,
  );
}

export function getLocalAttachmentDisplayRow(
  row: LocalDocumentInfoAttachmentRow,
  openBlobBrowserRoute: OpenBlobBrowserRoute,
  resolveUserLabel?: ExplorerAttributionUserLabelResolver | undefined,
): AttachmentDisplayRow {
  const { attachment, remoteBinding } = row;
  const time = attachment.createdAt ?? attachment.updatedAt;
  const bindingId = remoteBinding?.bindingId ?? attachment.bindingId ?? null;
  const provenance = mergeLocalAttachmentProvenance(
    attachment,
    remoteBinding,
    resolveUserLabel,
  );
  return {
    bindingId,
    detailKey: `${attachment.slotId}:${attachment.storageKey}`,
    blob: {
      disabled: !attachment.blobId && !attachment.storageKey,
      label: compactId(attachment.blobId ?? attachment.storageKey),
      open: () =>
        openBlobBrowserRoute({
          blobId: attachment.blobId,
          storageKey: attachment.storageKey,
        }),
      title: attachment.blobId ?? undefined,
    },
    key: `${row.state}:${attachment.slotId}:${attachment.blobId ?? ""}:${attachment.storageKey}`,
    kind: {
      text: getExplorerDocumentInfoAttachmentKindLabel(row.state),
      title: bindingId ?? undefined,
    },
    name: {
      text: attachment.name ?? attachment.mimeType ?? "-",
      title: bindingId
        ? `${attachment.storageKey} ${bindingId}`
        : attachment.storageKey,
    },
    provenance,
    size: formatByteLength(attachment.byteLength),
    slot: { text: compactId(attachment.slotId), title: attachment.slotId },
    storageKey: attachment.storageKey,
    time: {
      text: formatMiniAppDateTime(time, { emptyFallback: "-" }),
      title: time ?? undefined,
    },
  };
}

export function getRemoteAttachmentDisplayRow(
  row: RemoteDocumentInfoAttachmentRow,
  openBlobBrowserRoute: OpenBlobBrowserRoute,
  resolveUserLabel?: ExplorerAttributionUserLabelResolver | undefined,
): AttachmentDisplayRow {
  const { binding } = row;
  return {
    bindingId: binding.bindingId,
    detailKey: `remote:${binding.bindingId}`,
    blob: {
      disabled: false,
      label: compactId(binding.blobId),
      open: () => openBlobBrowserRoute({ blobId: binding.blobId }),
      title: binding.blobId,
    },
    key: `remote:${binding.bindingId}`,
    kind: { text: getExplorerDocumentInfoAttachmentKindLabel(row.state) },
    name: { text: compactId(binding.bindingId), title: binding.bindingId },
    provenance: buildAttachmentProvenance(binding, resolveUserLabel),
    size: "-",
    slot: { text: compactId(binding.slotId), title: binding.slotId },
    storageKey: null,
    time: { text: "-" },
  };
}

export function getAttachmentDetail(
  row: AttachmentDisplayRow,
): ExplorerInfoRowDetail {
  const fields: ExplorerInfoRowDetailField[] = [
    {
      id: "name",
      label: EXPLORER_LABELS.documentInfoAttachmentNameColumn,
      value: row.name.text,
    },
    {
      id: "kind",
      label: EXPLORER_LABELS.documentInfoAttachmentKindColumn,
      value: row.kind.text,
    },
    {
      copyable: true,
      id: "slot",
      label: EXPLORER_LABELS.documentInfoAttachmentSlotColumn,
      value: row.slot.title,
    },
    {
      copyable: true,
      id: "blob",
      label: EXPLORER_LABELS.documentInfoAttachmentBlobColumn,
      value: row.blob.title,
    },
    {
      copyable: true,
      id: "storageKey",
      label: EXPLORER_LABELS.infoRowDetailStorageKeyRow,
      value: row.storageKey,
    },
    {
      copyable: true,
      id: "binding",
      label: EXPLORER_LABELS.infoRowDetailBindingRow,
      value: row.bindingId,
    },
    {
      id: "size",
      label: EXPLORER_LABELS.documentInfoAttachmentSizeColumn,
      value: row.size,
    },
    {
      id: "time",
      label: EXPLORER_LABELS.documentInfoAttachmentTimeColumn,
      value: formatExplorerInfoRowDetailTime(row.time.title),
    },
  ];
  const provenance = row.provenance;
  if (provenance) {
    const optionalFields: ReadonlyArray<ExplorerInfoRowDetailField> = [
      {
        id: "uploadedBy",
        label: EXPLORER_LABELS.infoRowDetailUploadedByRow,
        value: provenance.uploaderLabel,
      },
      {
        id: "uploadedDevice",
        label: EXPLORER_LABELS.infoRowDetailUploadedDeviceRow,
        value: provenance.uploaderDevice,
      },
      {
        id: "uploadedAt",
        label: EXPLORER_LABELS.infoRowDetailUploadedAtRow,
        value: formatExplorerInfoRowDetailTime(provenance.uploaderSignedAt),
      },
      {
        id: "boundBy",
        label: EXPLORER_LABELS.infoRowDetailBoundByRow,
        value: provenance.binderLabel,
      },
      {
        id: "boundDevice",
        label: EXPLORER_LABELS.infoRowDetailBoundDeviceRow,
        value: provenance.binderDevice,
      },
      {
        id: "boundAt",
        label: EXPLORER_LABELS.infoRowDetailBoundAtRow,
        value: formatExplorerInfoRowDetailTime(provenance.binderSignedAt),
      },
      {
        copyable: true,
        id: "replacesBinding",
        label: EXPLORER_LABELS.infoRowDetailReplacesBindingRow,
        value: provenance.previousBindingId,
      },
    ];
    for (const field of optionalFields) {
      if (field.value) fields.push(field);
    }
  }
  return {
    // Folded there is no Blob column, so the detail carries the same
    // open-in-blob-browser action the unfolded Blob button does.
    action: row.blob.disabled
      ? undefined
      : {
          label: EXPLORER_LABELS.infoRowDetailOpenBlobAction,
          run: row.blob.open,
        },
    fields,
    title: EXPLORER_LABELS.infoRowDetailAttachmentTitle,
  };
}
