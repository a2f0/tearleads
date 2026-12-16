import type {
  AccessEvent,
  AccessManifest,
  DocumentContentKeyKeyring,
  DocumentContentKeyPredecessorBridge,
  DocumentContentKeyTarget,
  DocumentLinkAccessEventBody,
  DocumentLinkSetManifestState,
  SignedDocumentContentKeyBundle,
} from "@tearleads/crypto";
import type {
  DocumentContentKeyTargetEnvelope,
  DocumentCreateRequest,
} from "@tearleads/validators/request";
import type { ContainerWriterProjectionResponse } from "@tearleads/validators/response";
import type { ContainerMutationAuthor } from "../../containers/shared/types";
import type { DocumentRecord } from "../../persistence/documents/records";

export type DocumentCreateAuthor = ContainerMutationAuthor;

export interface BuildDocumentCreatePlanInput {
  author: DocumentCreateAuthor;
  containerProjection: ContainerWriterProjectionResponse;
  /** Commits to the key `targetEnvelopes` wrap, at `contentKeyEpoch`. */
  contentKeyCommitment: string;
  contentKeyEpoch?: number;
  documentId?: string;
  eventId?: string;
  signedAt?: string;
  targetEnvelopes: readonly DocumentContentKeyTargetEnvelope[];
}

export interface DocumentContentKeyBundleArtifacts {
  readonly predecessorBridge: DocumentContentKeyPredecessorBridge | null;
  readonly sealedKeyring: DocumentContentKeyKeyring | null;
  readonly signedBundle: SignedDocumentContentKeyBundle;
}

export interface DocumentCreatePlan {
  body: DocumentLinkAccessEventBody;
  contentKeyArtifacts: DocumentContentKeyBundleArtifacts;
  documentId: string;
  event: AccessEvent;
  eventHash: string;
  manifest: AccessManifest;
  manifestHash: string;
  request: DocumentCreateRequest;
  state: DocumentLinkSetManifestState;
  targetHash: string;
  targets: DocumentContentKeyTarget[];
}

export type PersistedDocumentCreateState = Pick<
  DocumentRecord,
  | "documentId"
  | "contentKeyBundle"
  | "documentKekTargets"
  | "documentManifestBundle"
>;

export interface UnwrappedContainerKek {
  containerId: string;
  /**
   * Null for keyring-recovered historical keys, which carry key material and
   * the epoch id committing to it but no epoch record to hash.
   *
   * Such a key still satisfies a parent wrap: the epoch-record fingerprint is
   * a selector for choosing among envelopes, not the security boundary, so a
   * null hash falls back to selecting on the epoch id while AEAD authenticates
   * (see `containerKekPath.ts`). That is what lets a descendant pinned to a
   * rotated parent be opened rather than stranded.
   */
  keyEpochHash: string | null;
  keyMaterial: Uint8Array;
}
