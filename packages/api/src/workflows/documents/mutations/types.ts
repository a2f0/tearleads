import type { DatabaseTransaction } from "@tearleads/api-shared/postgres";
import type {
  PrincipalPolicyAuthorization,
  VerifiedContainerAccessManifest,
  VerifiedDocumentKekTargets,
  VerifiedDocumentLinkSetManifest,
} from "@tearleads/crypto";
import type {
  DocumentCreateRequest,
  DocumentLinkSetMutationRequest,
  DocumentPurgeRequest,
  DocumentSyncRequest,
} from "@tearleads/validators/request";
import type { DocumentPurgeResponse } from "@tearleads/validators/response";
import type { StagedBaselineCommit } from "./stagedBaselineCommit";

export interface CreateDocumentInput {
  readonly fingerprint: string;
  readonly request: DocumentCreateRequest;
  readonly userId: string;
}

export interface SyncDocumentInput {
  readonly documentId: string;
  readonly fingerprint: string;
  readonly request: DocumentSyncRequest;
  readonly userId: string;
}

export interface MutateDocumentLinkSetInput {
  readonly documentId: string;
  readonly eventType: "document.link" | "document.unlink";
  readonly fingerprint: string;
  readonly request: DocumentLinkSetMutationRequest;
  readonly userId: string;
}

export interface PurgeDocumentWorkflowResult {
  readonly containerIds: readonly string[];
  readonly containerPaths: Readonly<Record<string, readonly string[]>>;
  readonly response: DocumentPurgeResponse;
}

export interface PurgeDocumentInput {
  readonly documentId: string;
  readonly fingerprint: string;
  readonly request: DocumentPurgeRequest;
  readonly userId: string;
}

export type SyncSigningAuthority =
  | { readonly kind: "write"; readonly signingPublicKey: Uint8Array }
  | { readonly kind: "readOnly" };

export interface AppendDocumentUpdatesInput {
  readonly accessEpoch: number;
  /**
   * The stored commitment of the epoch the request writes at; every new
   * update's signed envelope must carry it.
   */
  readonly contentKeyCommitment: string;
  readonly documentId: string;
  /** A create's seed: the document has no committed spans yet. */
  readonly documentInsertedInTransaction: boolean;
  /** True when a post-purge recreation restored pre-purge peer-owner rows. */
  readonly hasRestoredPeerOwners?: boolean | undefined;
  readonly executor: DatabaseTransaction;
  readonly fingerprint: string;
  readonly organizationId: string;
  readonly request: DocumentSyncRequest;
  readonly signingAuthority: SyncSigningAuthority;
  /**
   * The staged baseline the request commits, locked and held to the
   * request's final segment: its segments are committed ahead of the
   * request's own updates.
   */
  readonly stagedBaseline?: StagedBaselineCommit | null | undefined;
  readonly userId: string;
  readonly writeAuthorization: DocumentWriteAuthorizationProof | null;
}

export interface DocumentWriteAuthorizationProof {
  readonly authorizingContainerPaths: readonly (readonly VerifiedContainerAccessManifest[])[];
  readonly documentKekTargets: VerifiedDocumentKekTargets;
  readonly documentManifest: VerifiedDocumentLinkSetManifest;
  readonly principalPolicies: readonly PrincipalPolicyAuthorization[];
}
