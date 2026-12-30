import type { EngineBlobVerifiedAttributionEvent } from "@tearleads/core/engine-wasm";
import type { StoredDocumentKind } from "../../../data/documents/documentKindTypes";

export type BlobVerifiedAttributionEvent = EngineBlobVerifiedAttributionEvent;

export type BlobInfoAttachmentKind = "local" | "pending";
export type BlobInfoSortDirection = "asc" | "desc";
export type BlobInfoSortKey = "byteLength" | "mimeType" | "updated";

export interface BlobInfoSort {
  readonly direction: BlobInfoSortDirection;
  readonly key: BlobInfoSortKey;
}

export interface BlobInfoDocumentReference {
  readonly attachmentKind: BlobInfoAttachmentKind;
  readonly binderDeviceId?: string | null | undefined;
  readonly binderDeviceLabel?: string | null | undefined;
  readonly binderKeyFingerprint?: string | null | undefined;
  readonly binderSignedAt?: string | null | undefined;
  readonly binderUserId?: string | null | undefined;
  readonly bindingId?: string | null | undefined;
  readonly blobId: string | null;
  readonly byteLength: number;
  readonly containerId: string | null;
  readonly createdAt: string | null;
  readonly documentIcon?: string | null | undefined;
  readonly documentId: string | null;
  readonly documentKind: StoredDocumentKind | null;
  readonly documentTitle: string | null;
  readonly localId: string;
  readonly mimeType: string | null;
  readonly name: string | null;
  readonly previousBindingId?: string | null | undefined;
  readonly slotId: string;
  readonly storageKey: string;
  readonly updatedAt: string | null;
  readonly uploaderDeviceId?: string | null | undefined;
  readonly uploaderDeviceLabel?: string | null | undefined;
  readonly uploaderKeyFingerprint?: string | null | undefined;
  readonly uploaderSignedAt?: string | null | undefined;
  readonly uploaderUserId?: string | null | undefined;
}

export interface BlobInfo {
  readonly attributionEvents?:
    | ReadonlyArray<BlobVerifiedAttributionEvent>
    | undefined;
  readonly blobId: string | null;
  readonly byteLength: number;
  readonly createdAt: string | null;
  readonly documentCount: number;
  readonly key: string;
  readonly mimeType: string | null;
  readonly name: string | null;
  // Identity-wide display attribution from referenced document containers;
  // null when missing or inconsistent rather than guessing across a boundary.
  readonly organizationId: string | null;
  readonly referenceCount: number;
  readonly references: ReadonlyArray<BlobInfoDocumentReference>;
  readonly storageKey: string;
  readonly updatedAt: string | null;
  readonly uploaderDeviceId?: string | null | undefined;
  readonly uploaderDeviceLabel?: string | null | undefined;
  readonly uploaderKeyFingerprint?: string | null | undefined;
  readonly uploaderSignedAt?: string | null | undefined;
  readonly uploaderUserId?: string | null | undefined;
}

export interface BlobInfoList {
  readonly rows: ReadonlyArray<BlobInfo>;
  readonly totalCount: number;
}

export interface BlobInfoInput {
  readonly limit?: number | undefined;
  readonly offset?: number | undefined;
  readonly query?: string | undefined;
  readonly sort?: BlobInfoSort | undefined;
}
