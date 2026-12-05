import type {
  AccessEvent,
  AccessManifest,
  ContainerAccessManifestState,
  ContainerCreateAccessEventBody,
  ContainerDirectGrant,
  ContainerGrantAccessEventBody,
  ContainerGrantPrincipalHead,
  ContainerKekKeyring,
  ContainerKekRecipientTarget,
  ContainerKeyEpoch,
  ContainerKeyWrap,
  ContainerMoveAccessEventBody,
  ContainerRekeyAccessEventBody,
  ContainerRevokeAccessEventBody,
  ContainerUserRecipientKey,
} from "@tearleads/crypto";
import type {
  AccessManifestBundleWire,
  ContainerCreateWithMetadataDocumentRequest,
  ContainerMutationRequest,
  ContainerRotationRequest,
} from "@tearleads/validators/request";
import type {
  ContainerCreateWithMetadataDocumentResponse,
  ContainerKekResponse,
  ContainerMutationResponse,
  ContainerRotationResponse,
  ContainerShareResponse,
  ContainerWriterProjectionResponse,
  OrganizationReadModelDeltaResponse,
  ReferencedPrincipalStateResponse,
} from "@tearleads/validators/response";
import type { PrincipalPolicyCurrentEvidence } from "../../principalContracts/principalPolicyEvidence";
import type { UnwrapSecretKey } from "../../shared/unwrapSecretKeys";
import type { ExecSql } from "../../sqlite/sqlSchema";
import type { ContainerMutationRequestOptions } from "./mutationRequestOptions";
import type { ContainerReciteApi } from "./reciteApi";

/**
 * A caller that can retire passes `stillCurrent`: once it turns false the read
 * neither renews the session nor delivers its response.
 */
interface ContainerWriterProjectionReadOptions {
  readonly stillCurrent?: (() => boolean) | undefined;
}

export interface ContainerMutationAuthor {
  organizationId: string;
  signerDeviceId: string;
  signerKeyFingerprint: string;
  signerPrivateKey: Uint8Array;
  signerUserId: string;
}

export interface BuildContainerCreatePlanInput {
  author: ContainerMutationAuthor;
  containerId?: string | undefined;
  containerKey: Uint8Array;
  containerKeyEpochId?: string | undefined;
  eventId?: string | undefined;
  /**
   * Optional group grant to bake into the
   * create manifest, wrapping the new container key to that principal in
   * addition to the normal parent-inheritance wrap. Used to birth a child
   * container that is directly readable by a group — e.g. the org public
   * metadata container granted to the reserved Members group. The principal's
   * verified policy must also be supplied via `principalPolicies` so the server
   * can derive the recipient target.
   */
  managedPrincipalGrant?:
    | {
        accessLevel: ContainerDirectGrant["accessLevel"];
        principalEncapsulationPublicKey: string;
        principalHead: ContainerGrantPrincipalHead;
      }
    | undefined;
  metadataDocumentId?: string | undefined;
  systemSlot?: string | null | undefined;
  parentProjection: ContainerWriterProjectionResponse;
  principalPolicies?: readonly PrincipalPolicyCurrentEvidence[] | undefined;
  signedAt?: string | undefined;
}

export interface ContainerCreatePlan {
  body: ContainerCreateAccessEventBody;
  containerId: string;
  containerKeyEpochId: string;
  event: AccessEvent;
  eventHash: string;
  keyEpoch: ContainerKeyEpoch;
  keyEpochHash: string;
  keyTargetHash: string;
  manifest: AccessManifest;
  manifestHash: string;
  metadataDocumentId: string;
  parentContainerId: string | null;
  parentManifestHash: string | null;
  recipientTargets: ContainerKekRecipientTarget[];
  request: ContainerMutationRequest;
  state: ContainerAccessManifestState;
  wraps: ContainerKeyWrap[];
}

export interface MaterializedContainerCreatePlan {
  containerKey: Uint8Array;
  plan: ContainerCreatePlan;
}

export interface ContainerCreatePlanContext
  extends BuildContainerCreatePlanInput {
  containerKeyPublicKey: string;
  containerId: string;
  containerKeyEpochId: string;
  eventId: string;
  metadataDocumentId: string;
  parent: ParentContainerCreateContext;
  signedAt: string;
}

export interface ContainerMutationSubmitFailure {
  readonly code?: string | undefined;
  readonly message: string;
  readonly ok: false;
  readonly report: () => void;
  readonly stalePrincipalHeads?:
    | readonly ReferencedPrincipalStateResponse[]
    | undefined;
  readonly status: number | null;
  /** The organization already holds the create's system slot. */
  readonly systemSlotTaken?: true | undefined;
}

export type ContainerMutationSubmitResult<T> =
  | {
      readonly data: T;
      readonly ok: true;
    }
  | ContainerMutationSubmitFailure;

export interface ContainerCreateApi {
  createContainerWithMetadataDocumentResult(
    input: ContainerCreateWithMetadataDocumentRequest,
    options?: ContainerMutationRequestOptions,
  ): Promise<
    ContainerMutationSubmitResult<ContainerCreateWithMetadataDocumentResponse>
  >;
  evictContainerWriterProjection(containerId: string): void;
  getContainerWriterProjection(
    containerId: string,
    options?: ContainerWriterProjectionReadOptions,
  ): Promise<ContainerWriterProjectionResponse | null>;
}

export interface ContainerShareApi extends ContainerReciteApi {
  getContainerWriterProjection(
    containerId: string,
    options?: ContainerWriterProjectionReadOptions,
  ): Promise<ContainerWriterProjectionResponse | null>;
  shareContainer(
    containerId: string,
    input: ContainerMutationRequest,
    options?: ContainerMutationRequestOptions,
  ): Promise<ContainerMutationResponse | null>;
  /** Tells a stale path, which a fresh projection clears, from a refusal. */
  shareContainerResult?(
    containerId: string,
    input: ContainerMutationRequest,
    options?: ContainerMutationRequestOptions,
  ): Promise<ContainerMutationSubmitResult<ContainerShareResponse>>;
  evictContainerWriterProjection?(containerId: string): void;
}

/**
 * Sends the organization read-model cursor a share holds, so its response can
 * carry the delta from it; the share settles the lease once it ends.
 */
export interface ContainerShareCommittedReadModel {
  begin(): Promise<{
    readonly heldCursor: string | undefined;
    settle(delta: OrganizationReadModelDeltaResponse | undefined): void;
  }>;
}

/**
 * A status-bearing rotation outcome. A refusal that names
 * `requiredContainerIds` is answerable: sign those descendant rekeys and
 * resubmit with them carried.
 */
export type ContainerRotationResult =
  | { readonly ok: true; readonly data: ContainerRotationResponse }
  | {
      readonly ok: false;
      readonly code?: string | undefined;
      readonly message?: string | undefined;
      /** Surface a failure that was submitted with `reportErrors: false`. */
      readonly report?: (() => void) | undefined;
      readonly requiredContainerIds?: readonly string[] | undefined;
      readonly status: number | null;
    };

export interface ContainerMoveApi extends ContainerReciteApi {
  getContainerWriterProjection(
    containerId: string,
    options?: ContainerWriterProjectionReadOptions,
  ): Promise<ContainerWriterProjectionResponse | null>;
  getContainerWriterProjectionResult?(
    containerId: string,
    options?: ContainerWriterProjectionReadOptions,
  ): Promise<
    | { readonly data: ContainerWriterProjectionResponse; readonly ok: true }
    | {
        readonly code?: string | undefined;
        readonly message: string;
        readonly ok: false;
        readonly status: number | null;
      }
  >;
  moveContainer(
    containerId: string,
    input: ContainerRotationRequest,
    options?: ContainerMutationRequestOptions,
  ): Promise<ContainerRotationResponse | null>;
  /** Optional status-bearing variant; without it nothing can be carried. */
  moveContainerResult?(
    containerId: string,
    input: ContainerRotationRequest,
    options?: ContainerMutationRequestOptions,
  ): Promise<ContainerRotationResult>;
}

export interface ContainerRevokeApi extends ContainerReciteApi {
  evictContainerWriterProjection?(containerId: string): void;
  evictWriterProjectionsCiting?(containerIds: readonly string[]): void;
  getContainerWriterProjection(
    containerId: string,
    options?: ContainerWriterProjectionReadOptions,
  ): Promise<ContainerWriterProjectionResponse | null>;
  revokeContainer(
    containerId: string,
    input: ContainerRotationRequest,
    options?: ContainerMutationRequestOptions,
  ): Promise<ContainerRotationResponse | null>;
  /** Optional status-bearing variant; without it nothing can be carried. */
  revokeContainerResult?(
    containerId: string,
    input: ContainerRotationRequest,
    options?: ContainerMutationRequestOptions,
  ): Promise<ContainerRotationResult>;
}

export interface CreateRemoteContainerResult {
  containerKey: Uint8Array;
  containerId: string;
  metadataDocumentId: string;
  plan: ContainerCreatePlan;
  response: ContainerMutationResponse;
}

export interface ContainerSharePlan {
  body: ContainerGrantAccessEventBody;
  /** The unchanged epoch's stored keyring, echoed back by the server. */
  previousKeyring?: Record<string, unknown> | null | undefined;
  containerId: string;
  event: AccessEvent;
  eventHash: string;
  grant: ContainerDirectGrant;
  keyEpoch: ContainerKeyEpoch;
  manifest: AccessManifest;
  manifestHash: string;
  previousManifest: AccessManifestBundleWire;
  recipientTarget: ContainerKekRecipientTarget;
  request: ContainerMutationRequest;
  state: ContainerAccessManifestState;
  userRecipientKeys: ContainerUserRecipientKey[];
  wraps: ContainerKeyWrap[];
}

export interface MaterializedContainerSharePlan {
  containerKey: Uint8Array;
  plan: ContainerSharePlan;
}

export interface ContainerRevokePlan {
  body: ContainerRevokeAccessEventBody;
  containerId: string;
  containerKeyEpochId: string;
  event: AccessEvent;
  eventHash: string;
  keyEpoch: ContainerKeyEpoch;
  keyring: ContainerKekKeyring;
  manifest: AccessManifest;
  manifestHash: string;
  previousManifest: AccessManifestBundleWire;
  request: ContainerMutationRequest;
  state: ContainerAccessManifestState;
  userRecipientKeys: ContainerUserRecipientKey[];
  wraps: ContainerKeyWrap[];
}

export interface MaterializedContainerRevokePlan {
  containerKey: Uint8Array;
  plan: ContainerRevokePlan;
}

export interface ContainerRekeyPlan {
  body: ContainerRekeyAccessEventBody;
  containerId: string;
  containerKeyEpochId: string;
  event: AccessEvent;
  eventHash: string;
  keyEpoch: ContainerKeyEpoch;
  keyring: ContainerKekKeyring;
  manifest: AccessManifest;
  manifestHash: string;
  previousManifest: AccessManifestBundleWire;
  request: ContainerMutationRequest;
  state: ContainerAccessManifestState;
  userRecipientKeys: ContainerUserRecipientKey[];
  wraps: ContainerKeyWrap[];
}

export interface MaterializedContainerRekeyPlan {
  containerKey: Uint8Array;
  plan: ContainerRekeyPlan;
  writerProjection: ContainerWriterProjectionResponse;
}

export interface ContainerRekeyApi extends ContainerReciteApi {
  getContainerWriterProjection(
    containerId: string,
    options?: ContainerWriterProjectionReadOptions,
  ): Promise<ContainerWriterProjectionResponse | null>;
  rekeyContainer(
    containerId: string,
    input: ContainerRotationRequest,
    options?: ContainerMutationRequestOptions,
  ): Promise<ContainerRotationResponse | null>;
  /** Optional status-bearing variant; see DocumentSyncApi. */
  rekeyContainerResult?(
    containerId: string,
    input: ContainerRotationRequest,
    options?: ContainerMutationRequestOptions,
  ): Promise<ContainerRotationResult>;
}

export interface ContainerMovePlan {
  body: ContainerMoveAccessEventBody;
  containerId: string;
  containerKeyEpochId: string;
  event: AccessEvent;
  eventHash: string;
  keyEpoch: ContainerKeyEpoch;
  keyring: ContainerKekKeyring;
  manifest: AccessManifest;
  manifestHash: string;
  previousManifest: AccessManifestBundleWire;
  request: ContainerMutationRequest;
  state: ContainerAccessManifestState;
  wraps: ContainerKeyWrap[];
}

export interface MaterializedContainerMovePlan {
  containerKey: Uint8Array;
  plan: ContainerMovePlan;
}

export interface BuildMaterializedContainerMovePlanInput {
  author: ContainerMutationAuthor;
  containerKeyEpochId?: string | undefined;
  destinationParentProjection: ContainerWriterProjectionResponse;
  eventId?: string | undefined;
  execSql: ExecSql;
  previousProjection: ContainerWriterProjectionResponse;
  signedAt?: string | undefined;
  targetSecretKey: UnwrapSecretKey;
}

export interface ParentContainerCreateContext {
  manifest: ContainerWriterProjectionResponse["path"][number];
  kek: ContainerKekResponse;
}
