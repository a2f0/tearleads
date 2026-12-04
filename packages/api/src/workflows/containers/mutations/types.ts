import type {
  ApiDatabase,
  DatabaseTransaction,
} from "@tearleads/api-shared/postgres";
import type {
  AccessEventType,
  PrincipalPolicyAuthorization,
  VerifiedContainerAccessManifest,
} from "@tearleads/crypto";
import type {
  ContainerMutationRequest,
  ContainerRotationRequest,
} from "@tearleads/validators/request";
import type { ContainerMutationResponse } from "@tearleads/validators/response";
import type { getCurrentAccessManifestHead } from "../../../access/read/accessManifestStore";
import type { LiveContainerRow } from "../liveContainerRows";
import type { ContainerWriterProjectionContext } from "../writerProjection/types";

export type { ApiDatabase };

export interface AppliedContainerRekey {
  readonly ancestorIds: readonly string[];
  readonly request: ContainerMutationRequest;
  readonly response: ContainerMutationResponse;
}

/** The organization facts that decide every built-in container grant. */
export interface OrganizationBuiltinGrantSubjects {
  readonly adminGroupId: string;
  readonly memberGroupId: string;
  readonly rootContainerId: string;
}
// 503 covers transient failures bubbling up from the metadata-document write
// inside a container create (wrapped from DocumentMutationError).
export type ContainerMutationStatus = 400 | 403 | 404 | 409 | 503;

export interface MutateContainerInput {
  readonly expectedContainerId?: string;
  readonly expectedEventType: AccessEventType;
  readonly fingerprint: string;
  readonly request: ContainerMutationRequest;
  readonly userId: string;
}

/** The public boundary: a rotation may carry its descendant rekeys. */
export interface MutateContainerRotationInput
  extends Omit<MutateContainerInput, "request"> {
  /** The read-model cursor a sharer holds, for the committed delta. */
  readonly readModelCursor?: string | undefined;
  readonly request: ContainerRotationRequest;
}

export interface MutateContainerWithExecutorInput extends MutateContainerInput {
  readonly context?: ContainerMutationContext | undefined;
  readonly executor: DatabaseTransaction;
}

export type ContainerMutationHandlerInput = Omit<
  MutateContainerWithExecutorInput,
  "expectedEventType"
>;

export interface StoredContainerRow {
  readonly createdAt: Date;
  readonly depth: number;
  readonly id: string;
  readonly systemSlot: string | null;
  readonly organizationId: string;
  readonly parentId: string | null;
  readonly updatedAt: Date;
}

export type VerifiedContainerAccessState =
  VerifiedContainerAccessManifest["state"];

export type CurrentAccessManifestHead = Awaited<
  ReturnType<typeof getCurrentAccessManifestHead>
>;

export interface ContainerMutationContext {
  readonly executor: DatabaseTransaction;
  /**
   * Defer carried-rekey cap enforcement to the end of a multi-container batch
   * (e.g. mixed group revoke + grant rematerialization) so post-batch count is
   * checked once regardless of mutation order.
   */
  readonly deferCarriedRekeyCapCheck?: boolean | undefined;
  carriedRekeyCapCheckPending?: boolean | undefined;
  /**
   * Group grant additions, removals, and level changes are valid only while
   * the same transaction advances the matching signed group grant index.
   */
  readonly mutatingGroupPrincipalId?: string | undefined;
  readonly manifestHeadByContainerId: Map<string, CurrentAccessManifestHead>;
  /** Immutable organization facts cached within one write transaction. */
  readonly organizationBuiltinGrantSubjectsById?:
    | Map<string, OrganizationBuiltinGrantSubjects>
    | undefined;
  /**
   * Live container rows (organization and depth) read after the current lock
   * boundary. The organization lock every structural mutation takes keeps
   * them current until this transaction changes the tree itself.
   */
  readonly verifiedLiveContainers?: Map<string, LiveContainerRow> | undefined;
  /** Verified principal policies already proved under this transaction's locks. */
  readonly verifiedPrincipalPolicies?:
    | readonly PrincipalPolicyAuthorization[]
    | undefined;
  /** Independently verified manifests created earlier in the same batch. */
  readonly verifiedManifestByHash: Map<string, VerifiedContainerAccessManifest>;
  // Shared only with hash/id-addressed projection loaders during this write
  // transaction. Current-by-container lookups can become stale after a mutation
  // and must never consume this context's cache.
  readonly writerProjectionContext: ContainerWriterProjectionContext;
}
