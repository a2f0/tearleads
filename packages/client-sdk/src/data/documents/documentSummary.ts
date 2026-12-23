import type { ContainerAccessLevel } from "@tearleads/crypto";
import type { StoredDocumentKind } from "./documentKindTypes";

/** The attachment a listed document shows as its avatar, held on this device. */
export interface DocumentListAvatar {
  readonly byteLength: number;
  readonly mimeType: string | null;
  readonly storageKey: string;
}

/** What this device knows of a document's signed state and of its sync. */
interface DocumentSecurity {
  /** Null until the hash of the signed state is known. */
  readonly accessEpoch: number | null;
  /** Null if the server keeps no track of commits. */
  readonly lastCommitLsn: string | null;
  /** How many updates have reused operation IDs of this device. */
  readonly peerPreemptionCount: number;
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

/** What the engine answers for one document. A list has no `security`. */
export interface LoadedDocumentSummary extends DocumentSummary {
  security: DocumentSecurity | undefined;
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
