import type { DatabaseSession } from "@tearleads/api-shared/postgres";
import type {
  ContainerAccessLevel,
  PrincipalPolicyAuthorization,
  VerifiedContainerAccessManifest,
  VerifiedContainerKekState,
} from "@tearleads/crypto";
import {
  type AccessManifestBundleWireResponse,
  CONTAINER_PROJECTION_STATE_INVALID_ERROR_CODE,
} from "@tearleads/validators/response";
import type { StoredAccessManifestHead } from "../../../access/read/accessManifestStore";
import type {
  getContainerKeyEpochWithKeyring,
  listContainerKeyWraps,
} from "../../../access/read/containerKekStore";
import type { StoredDocumentContentKeyBundle } from "../../../access/read/documentContentKeyStore";
import type {
  DocumentHeadWithLinks,
  ResolvedDocumentKekTargetsResult,
} from "../../../access/read/documentKekTargets";
import type { SignerCache } from "../../signerPublicKey";
import type { StoredManifestLineage } from "./storedManifestLineage";
import type { AccessManifestVerificationMarkerStore } from "./verificationMarkers";

type ContainerWriterProjectionStatus = 403 | 404 | 409;

export class ContainerWriterProjectionError extends Error {
  constructor(
    message: string,
    readonly status: ContainerWriterProjectionStatus,
    readonly code: string | undefined = status === 409
      ? CONTAINER_PROJECTION_STATE_INVALID_ERROR_CODE
      : undefined,
  ) {
    super(message);
    this.name = "ContainerWriterProjectionError";
  }
}

export interface ContainerPathRow {
  readonly id: string;
  readonly organizationId: string;
  readonly parentId: string | null;
}

export interface ContainerAccessProjection {
  readonly accessLevel: ContainerAccessLevel;
  readonly path: AccessManifestBundleWireResponse[];
  readonly principalPolicies: PrincipalPolicyAuthorization[];
  readonly verifiedPath: VerifiedContainerAccessManifest[];
}

export type ContainerAccessProjectionResult =
  | {
      readonly status: "fulfilled";
      readonly value: ContainerAccessProjection;
    }
  | {
      readonly reason: ContainerWriterProjectionError;
      readonly status: "rejected";
    };

/**
 * Verified principal policies by principal reference, shared by the contexts
 * of one root-executor request. A transaction never carries one.
 */
export type PrincipalPolicyReferenceCache = Map<
  string,
  Promise<PrincipalPolicyAuthorization | undefined>
>;

export type DocumentFloorsByHash = Map<
  string,
  Map<string, VerifiedContainerAccessManifest>
>;

/**
 * A document's current head, with whether the requester already observed it.
 * `links` are the head's link projection rows when the same statement read
 * them, for the KEK target resolution that would otherwise read the head again.
 */
export interface DocumentHeadRead {
  readonly head: StoredAccessManifestHead;
  readonly links?: DocumentHeadWithLinks["links"] | undefined;
  readonly observed: boolean;
}

/**
 * Per-document rows a batch route read once for all of its documents, in
 * place of one read per document. A document absent from a map was not found
 * or not read, and the walk that reaches it issues the single read it always
 * has: every refusal still comes from the code that reads one document.
 */
export interface DocumentProjectionReads {
  readonly headByDocumentId: Map<string, DocumentHeadRead>;
  readonly kekTargetsByDocumentId: Map<
    string,
    ResolvedDocumentKekTargetsResult
  >;
  readonly latestContentKeyBundleByDocumentId: Map<
    string,
    StoredDocumentContentKeyBundle
  >;
  readonly writeDependencyHashesByDocumentId: Map<string, readonly string[]>;
}

export interface ContainerWriterProjectionContext {
  readonly keyEpochById: Map<
    string,
    NonNullable<Awaited<ReturnType<typeof getContainerKeyEpochWithKeyring>>>
  >;
  readonly keyWrapsByEpochId: Map<
    string,
    Awaited<ReturnType<typeof listContainerKeyWraps>>
  >;
  readonly containerKekStateByCacheKey: Map<
    string,
    Promise<ContainerKekProjection>
  >;
  readonly containerPathRowById: Map<string, Promise<ContainerPathRow>>;
  /** Live container -> organizationId already proved in this context's scope. */
  readonly liveContainerOrganizationById: Map<string, string>;
  readonly executor: DatabaseSession;
  readonly currentManifestBundleByContainerId: Map<
    string,
    Promise<AccessManifestBundleWireResponse>
  >;
  readonly manifestBundleByHash: Map<
    string,
    Promise<AccessManifestBundleWireResponse>
  >;
  readonly principalPolicyAuthorizationEvidence: readonly PrincipalPolicyAuthorization[];
  /** Set only by root-executor listings; see `PrincipalPolicyReferenceCache`. */
  readonly principalPolicyByReference?: PrincipalPolicyReferenceCache;
  readonly verifiedManifestByHash: Map<string, VerifiedContainerAccessManifest>;
  readonly verificationMarkers: AccessManifestVerificationMarkerStore;
  readonly signerByUserId: SignerCache;
  /** Containers whose retained lineage this request already loaded in bulk. */
  readonly prefetchedHistoryContainerIds: Set<string>;
  readonly manifestLineageByHash: StoredManifestLineage;
  /** Document manifest hash -> verified container head floor per containerId. */
  readonly documentFloorsByHash: DocumentFloorsByHash;
  /** Filled only by the batch projection routes; see `DocumentProjectionReads`. */
  readonly documentReads: DocumentProjectionReads;
}

export interface ContainerKekManifestHistory {
  readonly bundles: AccessManifestBundleWireResponse[];
  readonly verified: VerifiedContainerAccessManifest[];
}

export interface ContainerKekProjection {
  readonly manifestHistory: AccessManifestBundleWireResponse[];
  readonly state: VerifiedContainerKekState;
}

export interface ContainerAccessPath {
  readonly path: AccessManifestBundleWireResponse[];
  readonly verifiedPath: VerifiedContainerAccessManifest[];
}
