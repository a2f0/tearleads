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
import type {
  getContainerKeyEpochWithKeyring,
  listContainerKeyWraps,
} from "../../../access/read/containerKekStore";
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
 * Verified principal policies by principal reference, shared across the lanes
 * of a root-executor or `REPEATABLE READ READ ONLY` listing request. Any
 * transaction that writes (including verification markers) never carries one.
 */
export type PrincipalPolicyReferenceCache = Map<
  string,
  Promise<PrincipalPolicyAuthorization | undefined>
>;

export type DocumentFloorsByHash = Map<
  string,
  Map<string, VerifiedContainerAccessManifest>
>;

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
  /** Set only on root-executor or `READ ONLY` listing contexts; see `PrincipalPolicyReferenceCache`. */
  readonly principalPolicyByReference?: PrincipalPolicyReferenceCache;
  readonly verifiedManifestByHash: Map<string, VerifiedContainerAccessManifest>;
  readonly verificationMarkers: AccessManifestVerificationMarkerStore;
  readonly signerByUserId: SignerCache;
  /** Containers whose retained lineage this request already loaded in bulk. */
  readonly prefetchedHistoryContainerIds: Set<string>;
  readonly manifestLineageByHash: StoredManifestLineage;
  /** Document manifest hash -> verified container head floor per containerId. */
  readonly documentFloorsByHash: DocumentFloorsByHash;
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
