import type { ContainerAccessLevel } from "@tearleads/crypto";
import type { StoredDocumentKind } from "./documentKindTypes";

/** The attachment a listed document shows as its avatar, held on this device. */
export interface DocumentListAvatar {
  readonly byteLength: number;
  readonly mimeType: string | null;
  readonly storageKey: string;
}

export interface DocumentSummary {
  accessStateHash?: string | null;
  /** The document's avatar once its bytes are on this device; absent without one. */
  avatar?: DocumentListAvatar;
  createdAt?: string | null;
  effectiveAccessLevel?: ContainerAccessLevel | undefined;
  icon?: string | null;
  id: string;
  containerId: string | null;
  documentKind?: StoredDocumentKind;
  documentId: string | null;
  title: string;
  updatedAt: string;
}

export interface DiscoveredDocumentInput {
  accessEpoch: number;
  accessStateHash?: string | null;
  containerId: string;
  createdAt: string;
  documentId: string;
  effectiveAccessLevel?: ContainerAccessLevel | undefined;
  linkedContainerIds: ReadonlyArray<string>;
}
