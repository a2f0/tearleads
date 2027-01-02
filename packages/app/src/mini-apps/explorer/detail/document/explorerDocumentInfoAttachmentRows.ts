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
  formatExplorerInfoRowDetailTime,
  rowDetailId,
  rowDetailText,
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

/** Who signed one step of an attachment, from which device, and when. */
interface AttachmentSigner {
  readonly device: string | null;
  readonly label: string | null;
  readonly signedAt: string | null | undefined;
}

interface AttachmentProvenanceSummary {
  readonly binder: AttachmentSigner;
  readonly previousBindingId: string | null | undefined;
  readonly uploader: AttachmentSigner;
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
  provenance: AttachmentProvenanceSummary;
  size: string;
  slot: { text: string; title: string };
  storageKey: string | null;
  time: { text: string; title?: string | undefined };
}

function describeAttachmentSigner(
  signer: {
    readonly deviceId: string | null | undefined;
    readonly deviceLabel: string | null | undefined;
    readonly keyFingerprint: string | null | undefined;
    readonly signedAt: string | null | undefined;
    readonly userId: string | null | undefined;
  },
  resolveUserLabel: ExplorerAttributionUserLabelResolver | undefined,
): AttachmentSigner {
  const known = signer.userId || signer.keyFingerprint;
  return {
    device: formatExplorerVerifiedDevice(signer.deviceLabel, signer.deviceId),
    label: known
      ? getExplorerAttributionWriterLabel(
          {
            writerKeyFingerprint: signer.keyFingerprint,
            writerUserId: signer.userId,
          },
          resolveUserLabel,
        )
      : null,
    signedAt: signer.signedAt,
  };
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
): AttachmentProvenanceSummary {
  return {
    binder: describeAttachmentSigner(
      {
        deviceId: input.binderDeviceId,
        deviceLabel: input.binderDeviceLabel,
        keyFingerprint: input.binderKeyFingerprint,
        signedAt: input.binderSignedAt,
        userId: input.binderUserId,
      },
      resolveUserLabel,
    ),
    previousBindingId: input.previousBindingId,
    uploader: describeAttachmentSigner(
      {
        deviceId: input.uploaderDeviceId,
        deviceLabel: input.uploaderDeviceLabel,
        keyFingerprint: input.uploaderKeyFingerprint,
        signedAt: input.uploaderSignedAt,
        userId: input.uploaderUserId,
      },
      resolveUserLabel,
    ),
  };
}

function mergeLocalAttachmentProvenance(
  attachment: DocumentInfoAttachment,
  remoteBinding: DocumentInfoRemoteAttachmentBinding | null,
  resolveUserLabel?: ExplorerAttributionUserLabelResolver | undefined,
): AttachmentProvenanceSummary {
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

function getSignerFields(
  signer: AttachmentSigner,
  labels: { readonly at: string; readonly by: string; readonly device: string },
) {
  return [
    rowDetailText(labels.by, signer.label),
    rowDetailText(labels.device, signer.device),
    rowDetailText(labels.at, formatExplorerInfoRowDetailTime(signer.signedAt)),
  ];
}

export function getAttachmentDetail(
  row: AttachmentDisplayRow,
): ExplorerInfoRowDetail {
  const { provenance } = row;
  const fields = [
    rowDetailText(
      EXPLORER_LABELS.documentInfoAttachmentNameColumn,
      row.name.text,
    ),
    rowDetailText(
      EXPLORER_LABELS.documentInfoAttachmentKindColumn,
      row.kind.text,
    ),
    rowDetailId(
      EXPLORER_LABELS.documentInfoAttachmentSlotColumn,
      row.slot.title,
    ),
    rowDetailId(
      EXPLORER_LABELS.documentInfoAttachmentBlobColumn,
      row.blob.title,
    ),
    rowDetailId(EXPLORER_LABELS.infoRowDetailStorageKeyRow, row.storageKey),
    rowDetailId(EXPLORER_LABELS.infoRowDetailBindingRow, row.bindingId),
    rowDetailText(EXPLORER_LABELS.documentInfoAttachmentSizeColumn, row.size),
    rowDetailText(
      EXPLORER_LABELS.documentInfoAttachmentTimeColumn,
      formatExplorerInfoRowDetailTime(row.time.title),
    ),
  ];
  // Only what is known of who uploaded and bound it.
  const provenanceFields = [
    ...getSignerFields(provenance.uploader, {
      at: EXPLORER_LABELS.infoRowDetailUploadedAtRow,
      by: EXPLORER_LABELS.infoRowDetailUploadedByRow,
      device: EXPLORER_LABELS.infoRowDetailUploadedDeviceRow,
    }),
    ...getSignerFields(provenance.binder, {
      at: EXPLORER_LABELS.infoRowDetailBoundAtRow,
      by: EXPLORER_LABELS.infoRowDetailBoundByRow,
      device: EXPLORER_LABELS.infoRowDetailBoundDeviceRow,
    }),
    rowDetailId(
      EXPLORER_LABELS.infoRowDetailReplacesBindingRow,
      provenance.previousBindingId,
    ),
  ].filter((field) => field.value);
  return {
    // Folded there is no Blob column, so the detail carries the same
    // open-in-blob-browser action the unfolded Blob button does.
    action: row.blob.disabled
      ? undefined
      : {
          label: EXPLORER_LABELS.infoRowDetailOpenBlobAction,
          run: row.blob.open,
        },
    fields: [...fields, ...provenanceFields],
    title: EXPLORER_LABELS.infoRowDetailAttachmentTitle,
  };
}
