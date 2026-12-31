import type {
  EngineDocumentVerifiedAttributionSpan,
  EnginePeerWriterAttribution,
} from "../engine/engineSessionTypes";

export interface EngineVerifiedAccessEventAttribution {
  readonly objectKind: "container" | "document";
  readonly objectId: string;
  readonly eventHash: string;
  readonly organizationId: string;
  readonly epoch: number;
  readonly manifestHash: string | null;
  readonly previousManifestHash: string | null;
  readonly eventId: string;
  readonly eventType: string;
  readonly signerUserId: string;
  readonly signerDeviceId: string;
  readonly signerDeviceLabel: string | null;
  readonly signerKeyFingerprint: string;
  readonly signedAt: string;
  readonly detailJson: string;
  readonly transparencyLogId: string | null;
  readonly transparencyTreeSize: number | null;
  readonly transparencyLeafIndex: number | null;
}

export interface EngineBlobVerifiedAttributionEvent {
  readonly blobId: string;
  readonly eventHash: string;
  readonly documentId: string;
  readonly localId: string | null;
  readonly slotId: string;
  readonly bindingId: string;
  readonly previousBindingId: string | null;
  readonly eventType: "attachment.bind" | "attachment.detach";
  readonly binderUserId: string;
  readonly binderDeviceId: string;
  readonly binderDeviceLabel: string | null;
  readonly binderKeyFingerprint: string;
  readonly binderSignedAt: string;
  readonly uploaderUserId: string | null;
  readonly uploaderDeviceId: string | null;
  readonly uploaderDeviceLabel: string | null;
  readonly uploaderKeyFingerprint: string | null;
  readonly uploaderSignedAt: string | null;
  readonly writeHeaderHash: string | null;
  readonly documentManifestHash: string;
  readonly transparencyLogId: string | null;
  readonly transparencyTreeSize: number | null;
  readonly transparencyLeafIndex: number | null;
}

export interface EngineListBlobAttributionInput {
  readonly blobId?: string | undefined;
  readonly documentId?: string | undefined;
  readonly localId?: string | undefined;
}

export interface EngineListBlobAttributionResult {
  readonly events: ReadonlyArray<EngineBlobVerifiedAttributionEvent>;
}

export interface EngineListContainerAttributionInput {
  readonly containerId: string;
}

export interface EngineListContainerAttributionResult {
  readonly containerId: string;
  readonly accessEvents: ReadonlyArray<EngineVerifiedAccessEventAttribution>;
  readonly metadataSpans: ReadonlyArray<EngineDocumentVerifiedAttributionSpan>;
  readonly metadataContributors: ReadonlyArray<
    EnginePeerWriterAttribution & { readonly opCount: number }
  >;
}
