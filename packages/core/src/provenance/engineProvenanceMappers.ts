import type {
  EngineDocumentAttributionAuthorityKind,
  EngineDocumentVerifiedAttributionSpan,
  EngineTransparencyPosition,
} from "../engine/engineSessionTypes";
import { optNum } from "../engine-proto/engineProtoCodec";
import { ErrorCode } from "../generated/tearleads/core/v1/rpc_pb";
import type {
  BlobVerifiedAttributionEvent,
  ListBlobAttributionResponse,
} from "../generated/tearleads/engine/v1/blobs_pb";
import type { ListContainerAttributionResponse } from "../generated/tearleads/engine/v1/containers_pb";
import type { DocumentVerifiedAttributionSpan } from "../generated/tearleads/engine/v1/documents_pb";
import type { VerifiedAccessEventAttribution } from "../generated/tearleads/engine/v1/sync_types_pb";
import { TearleadsCoreError } from "../rpc";
import type {
  EngineBlobVerifiedAttributionEvent,
  EngineListBlobAttributionInput,
  EngineListBlobAttributionResult,
  EngineListContainerAttributionResult,
  EngineVerifiedAccessEventAttribution,
} from "./engineProvenanceTypes";

/** The one of `names` that the engine sent as `label`. */
function decodeName<Name extends string>(
  label: string,
  names: ReadonlyArray<Name>,
  value: string,
): Name {
  const name = names.find((known) => known === value);
  if (name === undefined) {
    throw new TearleadsCoreError(
      ErrorCode.INTERNAL,
      `unknown ${label} '${value}'`,
    );
  }
  return name;
}

const AUTHORITY_KINDS: ReadonlyArray<EngineDocumentAttributionAuthorityKind> = [
  "authored",
  "relayed",
  "direct",
  "local_uncommitted",
];

function mapTransparencyPosition(entry: {
  readonly transparencyLeafIndex?: bigint | undefined;
  readonly transparencyLogId?: string | undefined;
  readonly transparencyTreeSize?: bigint | undefined;
}): EngineTransparencyPosition {
  return {
    transparencyLeafIndex: optNum(entry.transparencyLeafIndex),
    transparencyLogId: entry.transparencyLogId ?? null,
    transparencyTreeSize: optNum(entry.transparencyTreeSize),
  };
}

export function mapVerifiedAttributionSpan(
  span: DocumentVerifiedAttributionSpan,
): EngineDocumentVerifiedAttributionSpan {
  return {
    authorDeviceId: span.authorDeviceId ?? null,
    authorDeviceLabel: span.authorDeviceLabel ?? null,
    authorKeyFingerprint: span.authorKeyFingerprint ?? null,
    authorUserId: span.authorUserId ?? null,
    authorityKind: decodeName(
      "attribution authorityKind",
      AUTHORITY_KINDS,
      span.authorityKind,
    ),
    endCounter: span.endCounter,
    peerId: span.peerId,
    receiveOrder: Number(span.receiveOrder),
    serverCreatedAt: span.serverCreatedAt,
    signedAt: span.signedAt,
    startCounter: span.startCounter,
    ...mapTransparencyPosition(span),
    updateId: span.updateId,
    writerDeviceId: span.writerDeviceId,
    writerDeviceLabel: span.writerDeviceLabel ?? null,
    writerKeyFingerprint: span.writerKeyFingerprint,
    writerUserId: span.writerUserId,
  };
}

export function mapVerifiedAccessEventAttribution(
  ev: VerifiedAccessEventAttribution,
): EngineVerifiedAccessEventAttribution {
  return {
    detailJson: ev.detailJson,
    epoch: Number(ev.epoch),
    eventHash: ev.eventHash,
    eventId: ev.eventId,
    eventType: ev.eventType,
    manifestHash: ev.manifestHash ?? null,
    objectId: ev.objectId,
    objectKind: decodeName(
      "attribution objectKind",
      ["container", "document"],
      ev.objectKind,
    ),
    organizationId: ev.organizationId,
    previousManifestHash: ev.previousManifestHash ?? null,
    signedAt: ev.signedAt,
    signerDeviceId: ev.signerDeviceId,
    signerDeviceLabel: ev.signerDeviceLabel ?? null,
    signerKeyFingerprint: ev.signerKeyFingerprint,
    signerUserId: ev.signerUserId,
    ...mapTransparencyPosition(ev),
  };
}

export function mapBlobVerifiedAttributionEvent(
  ev: BlobVerifiedAttributionEvent,
): EngineBlobVerifiedAttributionEvent {
  return {
    binderDeviceId: ev.binderDeviceId,
    binderDeviceLabel: ev.binderDeviceLabel ?? null,
    binderKeyFingerprint: ev.binderKeyFingerprint,
    binderSignedAt: ev.binderSignedAt,
    binderUserId: ev.binderUserId,
    bindingId: ev.bindingId,
    blobId: ev.blobId,
    documentId: ev.documentId,
    documentManifestHash: ev.documentManifestHash,
    eventHash: ev.eventHash,
    eventType: decodeName(
      "blob attribution eventType",
      ["attachment.bind", "attachment.detach"],
      ev.eventType,
    ),
    localId: ev.localId ?? null,
    previousBindingId: ev.previousBindingId ?? null,
    slotId: ev.slotId,
    ...mapTransparencyPosition(ev),
    uploaderDeviceId: ev.uploaderDeviceId ?? null,
    uploaderDeviceLabel: ev.uploaderDeviceLabel ?? null,
    uploaderKeyFingerprint: ev.uploaderKeyFingerprint ?? null,
    uploaderSignedAt: ev.uploaderSignedAt ?? null,
    uploaderUserId: ev.uploaderUserId ?? null,
    writeHeaderHash: ev.writeHeaderHash ?? null,
  };
}

export function buildListBlobAttributionRequest(
  input: EngineListBlobAttributionInput,
) {
  return {
    ...(input.blobId !== undefined ? { blobId: input.blobId } : {}),
    ...(input.documentId !== undefined ? { documentId: input.documentId } : {}),
    ...(input.localId !== undefined ? { localId: input.localId } : {}),
  };
}

export function mapListBlobAttributionResponse(
  res: ListBlobAttributionResponse,
): EngineListBlobAttributionResult {
  return {
    events: res.events.map(mapBlobVerifiedAttributionEvent),
  };
}

export function mapListContainerAttributionResponse(
  res: ListContainerAttributionResponse,
): EngineListContainerAttributionResult {
  return {
    accessEvents: res.accessEvents.map(mapVerifiedAccessEventAttribution),
    containerId: res.containerId,
    metadataContributors: res.metadataContributors.map((c) => ({
      opCount: Number(c.opCount),
      writerKeyFingerprint: c.writerKeyFingerprint,
      writerUserId: c.writerUserId,
    })),
    metadataSpans: res.metadataSpans.map(mapVerifiedAttributionSpan),
  };
}
