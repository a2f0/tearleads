import type {
  EngineDocumentAttributionAuthorityKind,
  EngineDocumentVerifiedAttributionSpan,
} from "../engine/engineSessionTypes";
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

function decodeAuthorityKind(
  value: string,
): EngineDocumentAttributionAuthorityKind {
  if (
    value === "authored" ||
    value === "relayed" ||
    value === "direct" ||
    value === "local_uncommitted"
  ) {
    return value;
  }
  throw new TearleadsCoreError(
    ErrorCode.INTERNAL,
    `unknown attribution authorityKind '${value}'`,
  );
}

export function mapVerifiedAttributionSpan(
  span: DocumentVerifiedAttributionSpan,
): EngineDocumentVerifiedAttributionSpan {
  return {
    authorDeviceId: span.authorDeviceId ?? null,
    authorDeviceLabel: span.authorDeviceLabel ?? null,
    authorKeyFingerprint: span.authorKeyFingerprint ?? null,
    authorUserId: span.authorUserId ?? null,
    authorityKind: decodeAuthorityKind(span.authorityKind),
    endCounter: span.endCounter,
    peerId: span.peerId,
    receiveOrder: Number(span.receiveOrder),
    serverCreatedAt: span.serverCreatedAt,
    signedAt: span.signedAt,
    startCounter: span.startCounter,
    transparencyLeafIndex:
      span.transparencyLeafIndex !== undefined
        ? Number(span.transparencyLeafIndex)
        : null,
    transparencyLogId: span.transparencyLogId ?? null,
    transparencyTreeSize:
      span.transparencyTreeSize !== undefined
        ? Number(span.transparencyTreeSize)
        : null,
    updateId: span.updateId,
    writerDeviceId: span.writerDeviceId,
    writerDeviceLabel: span.writerDeviceLabel ?? null,
    writerKeyFingerprint: span.writerKeyFingerprint,
    writerUserId: span.writerUserId,
  };
}

function decodeObjectKind(value: string): "container" | "document" {
  if (value === "container" || value === "document") {
    return value;
  }
  throw new TearleadsCoreError(
    ErrorCode.INTERNAL,
    `unknown attribution objectKind '${value}'`,
  );
}

function decodeBlobAttributionEventType(
  value: string,
): "attachment.bind" | "attachment.detach" {
  if (value === "attachment.bind" || value === "attachment.detach") {
    return value;
  }
  throw new TearleadsCoreError(
    ErrorCode.INTERNAL,
    `unknown blob attribution eventType '${value}'`,
  );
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
    objectKind: decodeObjectKind(ev.objectKind),
    organizationId: ev.organizationId,
    previousManifestHash: ev.previousManifestHash ?? null,
    signedAt: ev.signedAt,
    signerDeviceId: ev.signerDeviceId,
    signerDeviceLabel: ev.signerDeviceLabel ?? null,
    signerKeyFingerprint: ev.signerKeyFingerprint,
    signerUserId: ev.signerUserId,
    transparencyLeafIndex:
      ev.transparencyLeafIndex !== undefined
        ? Number(ev.transparencyLeafIndex)
        : null,
    transparencyLogId: ev.transparencyLogId ?? null,
    transparencyTreeSize:
      ev.transparencyTreeSize !== undefined
        ? Number(ev.transparencyTreeSize)
        : null,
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
    eventType: decodeBlobAttributionEventType(ev.eventType),
    localId: ev.localId ?? null,
    previousBindingId: ev.previousBindingId ?? null,
    slotId: ev.slotId,
    transparencyLeafIndex:
      ev.transparencyLeafIndex !== undefined
        ? Number(ev.transparencyLeafIndex)
        : null,
    transparencyLogId: ev.transparencyLogId ?? null,
    transparencyTreeSize:
      ev.transparencyTreeSize !== undefined
        ? Number(ev.transparencyTreeSize)
        : null,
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
