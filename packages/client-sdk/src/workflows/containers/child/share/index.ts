import {
  type ContainerAccessLevel,
  KeyingVerificationError,
} from "@tearleads/crypto";
import type { ContainerMutationRequest } from "@tearleads/validators/request";
import {
  type ContainerMutationResponse,
  type ContainerRotationResponse,
  type ContainerWriterProjectionResponse,
  committedReadModelDelta,
  type OrganizationReadModelDeltaResponse,
} from "@tearleads/validators/response";
import { isStaleParentContainerPathFailure } from "../../../../data/containers/shared/mutationFailures";
import type {
  ContainerMutationAuthor,
  ContainerRotationResult,
  ContainerShareApi,
  ContainerShareCommittedReadModel,
  ContainerSharePlan,
  MaterializedContainerSharePlan,
} from "../../../../data/containers/shared/types";
import {
  nullOnProjectionVerificationCancellation,
  type ProjectionUserKeyResolver,
  type ReferencedPrincipalPolicyWarmer,
  requireProjectionUserKeyResolver,
} from "../../../../data/keyingProjectionVerification";
import { ProjectionDependencyUnavailableError } from "../../../../data/shared/dependencyUnavailable";
import { reportAndRethrowKeyingVerificationError } from "../../../../data/shared/securityIncidents";
import {
  requireTrustedUserIdentityResolver,
  resolveCurrentUserEncryptionTarget,
  type TrustedUserIdentityResolver,
  type UserEncryptionKeyTarget,
} from "../../../../data/trustedUserIdentity";
import {
  type ContainerMutationCollaborators,
  type ContainerRotationBag,
  containerRotationBag,
} from "../../containerMutationCollaborators";
import {
  submitAcknowledgedContainerMutation,
  submitPlainContainerMutation,
} from "../mutationSubmit";
import { buildMaterializedContainerSharePlan } from "./shareMaterialization";
import { resolveShareProjection } from "./shareProjection";

async function buildCurrentContainerSharePlan(
  input: Parameters<typeof buildMaterializedContainerSharePlan>[0],
): Promise<MaterializedContainerSharePlan | null> {
  return nullOnProjectionVerificationCancellation(() =>
    buildMaterializedContainerSharePlan(input),
  );
}

export interface ShareRemoteContainerRequest {
  accessLevel: ContainerAccessLevel;
  author: ContainerMutationAuthor;
  /** Sends the read-model cursor the sharer holds; none without it. */
  committedReadModel?: ContainerShareCommittedReadModel | undefined;
  containerId: string;
  eventId?: string | undefined;
  previousProjection?: ContainerWriterProjectionResponse | undefined;
  recipientUserId: string;
  resolveProjectionUserKey: ProjectionUserKeyResolver;
  signedAt?: string | undefined;
  stillCurrent?: (() => boolean) | undefined;
  warmReferencedPrincipalPolicies?: ReferencedPrincipalPolicyWarmer | undefined;
}

type ShareRemoteContainerInput = ShareRemoteContainerRequest &
  ContainerRotationBag<ContainerShareApi> & {
    resolveTrustedUserIdentity: TrustedUserIdentityResolver;
  };

export type SharedRemoteContainer = {
  containerKey: Uint8Array;
  plan: ContainerSharePlan;
  response: ContainerMutationResponse;
};

/** A share's outcome, whose acknowledgement may carry a read-model delta. */
type ContainerShareSubmitResult =
  | {
      readonly ok: true;
      readonly data: ContainerRotationResponse & {
        readonly readModel?: unknown;
      };
    }
  | Extract<ContainerRotationResult, { ok: false }>;

/** A path a head advanced under, which a share plans once more (#2647). */
const STALE_PATH = Symbol("stale-path");

/**
 * Submit through the status-bearing endpoint when the adapter has one. The
 * refusal that ends the share is reported once submission settles, as the
 * plain endpoint's would be; a stale path the share plans again is not.
 */
async function submitShare(
  input: ShareRemoteContainerInput,
  request: ContainerMutationRequest,
  retriesStalePath: boolean,
  readModelCursor: string | undefined,
): Promise<ContainerShareSubmitResult> {
  const options = {
    expectedPaymentRequiredOrganizationId: input.author.organizationId,
    stillCurrent: input.stillCurrent,
  };
  const { shareContainerResult } = input.apiClient;
  if (!shareContainerResult) {
    return submitPlainContainerMutation(() =>
      input.apiClient.shareContainer(input.containerId, request, options),
    );
  }
  const result = await shareContainerResult.call(
    input.apiClient,
    input.containerId,
    request,
    {
      ...options,
      ...(readModelCursor ? { readModelCursor } : {}),
      reportErrors: false,
    },
  );
  if (result.ok) return { ok: true, data: result.data };
  return retriesStalePath && isStaleParentContainerPathFailure(result)
    ? { ok: false, code: result.code, status: result.status }
    : result;
}

function planShare(
  input: ShareRemoteContainerInput,
  recipientUserEncryptionKey: UserEncryptionKeyTarget,
  resolveProjectionUserKey: ProjectionUserKeyResolver,
) {
  return resolveShareProjection(input, resolveProjectionUserKey).then(
    (previousProjection) =>
      previousProjection &&
      buildCurrentContainerSharePlan({
        accessLevel: input.accessLevel,
        author: input.author,
        eventId: input.eventId,
        execSql: input.execSql,
        previousProjection,
        recipient: {
          subjectId: input.recipientUserId,
          subjectType: "user",
          userEncryptionKey: recipientUserEncryptionKey,
        },
        resolveProjectionUserKey,
        signedAt: input.signedAt,
        stillCurrent: input.stillCurrent,
        targetSecretKey: input.targetSecretKey,
        warmReferencedPrincipalPolicies: input.warmReferencedPrincipalPolicies,
      }),
  );
}

async function shareRemoteContainerOnce(
  input: ShareRemoteContainerInput,
  recipientUserEncryptionKey: UserEncryptionKeyTarget,
  resolveProjectionUserKey: ProjectionUserKeyResolver,
  retriesStalePath: boolean,
): Promise<SharedRemoteContainer | typeof STALE_PATH | null> {
  let materializedPlan: Awaited<ReturnType<typeof planShare>>;
  try {
    materializedPlan = await planShare(
      input,
      recipientUserEncryptionKey,
      resolveProjectionUserKey,
    );
  } catch (error) {
    // The path the share was handed predates a pin this device has since
    // advanced, most often through its own re-citation, or its principal
    // history stops short of a checkpoint another workflow pinned meanwhile
    // (a retryable missing dependency, as a create refreshes). A fresh
    // projection is held to the same pins, so a server that rolls a head
    // back or withholds history still fails the share, on its second plan.
    if (
      retriesStalePath &&
      ((error instanceof KeyingVerificationError &&
        error.code === "rollback") ||
        error instanceof ProjectionDependencyUnavailableError)
    )
      return STALE_PATH;
    await reportAndRethrowKeyingVerificationError(
      error,
      input.reportSecurityIncident,
      {
        objectId: input.containerId,
        objectKind: "container",
        operation: "container.share",
        organizationId: input.author.organizationId,
      },
    );
    throw error;
  }
  if (!materializedPlan) return null;
  let stalePath = false;
  // The acknowledged submit rechecks currency after this lookup, and the
  // delta is offered only once the share's acknowledgement verified.
  const lease = await input.committedReadModel?.begin();
  let delta: OrganizationReadModelDeltaResponse | undefined;
  let shared: SharedRemoteContainer | null = null;
  try {
    shared = await submitAcknowledgedContainerMutation({
      reportSecurityIncident: input.reportSecurityIncident,
      recitationPolicies: [],
      apiClient: input.apiClient,
      author: input.author,
      containerKey: materializedPlan.containerKey,
      execSql: input.execSql,
      plan: materializedPlan.plan,
      stillCurrent: input.stillCurrent,
      submit: async () => {
        const result = await submitShare(
          input,
          materializedPlan.plan.request,
          retriesStalePath,
          lease?.heldCursor,
        );
        if (result.ok)
          delta = committedReadModelDelta(
            result.data.readModel,
            input.author.organizationId,
          );
        stalePath =
          !result.ok &&
          retriesStalePath &&
          isStaleParentContainerPathFailure(result);
        return result;
      },
    });
  } finally {
    lease?.settle(shared ? delta : undefined);
  }
  return shared ?? (stalePath ? STALE_PATH : null);
}

/**
 * Share a container with a user. A head on the signed path can advance while
 * the share is in flight, most often under this device's own background
 * re-citation of held descendants after a share above it. The API refuses
 * that as a stale path, and verification refuses a projection behind a local
 * pin or checkpoint; either way the share is planned once more from a fresh
 * projection, as a create under a stale parent is.
 */
export async function shareRemoteContainer(
  collaborators: ContainerMutationCollaborators<ContainerShareApi>,
  request: ShareRemoteContainerRequest,
): Promise<SharedRemoteContainer | null> {
  const input: ShareRemoteContainerInput = {
    ...request,
    ...containerRotationBag(collaborators),
    resolveTrustedUserIdentity: collaborators.resolveTrustedUserIdentity,
  };
  const resolveProjectionUserKey = requireProjectionUserKeyResolver(
    input.resolveProjectionUserKey,
    "Remote container share",
  );
  const resolveTrustedUserIdentity = requireTrustedUserIdentityResolver(
    input.resolveTrustedUserIdentity,
  );
  const recipientIdentity = await resolveTrustedUserIdentity(
    input.recipientUserId,
  );
  if (!recipientIdentity || input.stillCurrent?.() === false) {
    return null;
  }
  const recipientUserEncryptionKey = await resolveCurrentUserEncryptionTarget({
    identity: recipientIdentity,
    userDeviceChain: resolveTrustedUserIdentity.userDeviceChain,
  });
  if (input.stillCurrent?.() === false) {
    return null;
  }
  const first = await shareRemoteContainerOnce(
    input,
    recipientUserEncryptionKey,
    resolveProjectionUserKey,
    true,
  );
  if (first !== STALE_PATH) return first;
  if (input.stillCurrent?.() === false) return null;
  input.apiClient.evictContainerWriterProjection?.(input.containerId);
  const refreshedRecipientUserEncryptionKey =
    await resolveCurrentUserEncryptionTarget({
      identity: recipientIdentity,
      refresh: true,
      userDeviceChain: resolveTrustedUserIdentity.userDeviceChain,
    });
  if (input.stillCurrent?.() === false) return null;
  const second = await shareRemoteContainerOnce(
    { ...input, previousProjection: undefined },
    refreshedRecipientUserEncryptionKey,
    resolveProjectionUserKey,
    false,
  );
  return second === STALE_PATH ? null : second;
}
