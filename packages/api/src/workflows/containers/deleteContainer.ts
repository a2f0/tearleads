import type {
  ApiDatabase,
  DatabaseTransaction,
} from "@tearleads/api-shared/postgres";
import {
  normalizeContainerDeleteAccessEventBody,
  type PrincipalPolicyAuthorization,
  type VerifiedAccessEvent,
  type VerifiedContainerAccessManifest,
  verifyContainerDeleteEvent,
} from "@tearleads/crypto";
import type { ContainerDeleteRequest } from "@tearleads/validators/request";
import { storeVerifiedAccessEventInTransaction } from "../../access/write/accessManifestStore";
import { isCanonicalLowercaseUuid } from "../../utils/postgresSql";
import {
  commitContainerDeletion,
  DeleteContainerError,
  type DeleteContainerOutcome,
  lockContainerDeletion,
} from "./containerDeletion";
import {
  mutationStateStale,
  runConflictBoundary,
  toMutationError,
} from "./mutations/errors";
import { verifyMutationEvent } from "./mutations/shared/events";
import {
  ContainerWriterProjectionError,
  createContainerWriterProjectionContext,
  resolveContainerAccessProjection,
} from "./writerProjection";

async function resolveDeletePath(input: {
  readonly containerId: string;
  readonly executor: DatabaseTransaction;
  readonly userId: string;
}) {
  const context = createContainerWriterProjectionContext(input.executor);
  try {
    const { principalPolicies, verifiedPath } =
      await resolveContainerAccessProjection({
        ...input,
        context,
        minimumAccessLevel: "admin",
      });
    const target = verifiedPath.at(-1);
    if (!target) {
      throw new DeleteContainerError("Container not found", 404);
    }
    return { principalPolicies, target, verifiedPath };
  } catch (error) {
    if (error instanceof ContainerWriterProjectionError) {
      throw new DeleteContainerError(error.message, error.status);
    }
    throw error;
  }
}

/** Holds the signed `event` to the container's current path. */
async function assertEventDeletes(input: {
  readonly containerId: string;
  readonly event: VerifiedAccessEvent;
  readonly principalPolicies: readonly PrincipalPolicyAuthorization[];
  readonly verifiedPath: readonly VerifiedContainerAccessManifest[];
}): Promise<void> {
  const { containerId, event, principalPolicies, verifiedPath } = input;
  const signed = normalizeContainerDeleteAccessEventBody(
    event.body,
  ).authorizingContainerManifestHashes;
  if (
    signed.length !== verifiedPath.length ||
    verifiedPath.some(({ manifestHash }, at) => manifestHash !== signed[at])
  ) {
    throw mutationStateStale("Container path is stale");
  }
  const verified = await verifyContainerDeleteEvent({
    authorizingContainerPath: verifiedPath,
    event,
    expectedContainerId: containerId,
    principalPolicies,
  });
  if (!verified.ok) throw verified.error;
}

async function deleteContainerWithExecutor(input: {
  readonly containerId: string;
  readonly event: VerifiedAccessEvent;
  readonly executor: DatabaseTransaction;
  readonly userId: string;
}): Promise<DeleteContainerOutcome> {
  const initial = await resolveDeletePath(input);
  await lockContainerDeletion(input.executor, initial.target.state);
  const { principalPolicies, target, verifiedPath } =
    await resolveDeletePath(input);
  if (target.state.organizationId !== initial.target.state.organizationId) {
    throw new DeleteContainerError("Container organization mismatch", 409);
  }
  const { event, executor, userId } = input;
  await assertEventDeletes({ ...input, principalPolicies, verifiedPath });
  return commitContainerDeletion({
    eventHash: event.eventHash,
    executor,
    storeEvent: async () => {
      await runConflictBoundary(() =>
        storeVerifiedAccessEventInTransaction(event, executor),
      );
    },
    userId,
    verifiedPath,
  });
}

export interface DeleteContainerInput {
  readonly containerId: string;
  readonly fingerprint: string;
  readonly request: ContainerDeleteRequest;
  readonly userId: string;
}

/** Deletes a container by the event an admin signed, and keeps the event. */
export async function deleteContainer(
  db: ApiDatabase,
  input: DeleteContainerInput,
): Promise<DeleteContainerOutcome> {
  const { containerId, fingerprint, request, userId } = input;
  if (!isCanonicalLowercaseUuid(containerId)) {
    throw new DeleteContainerError("Invalid containerId", 400);
  }
  try {
    return await db.transaction(async (executor) => {
      const event = await verifyMutationEvent(executor, {
        expectedContainerId: containerId,
        expectedEventType: "container.delete",
        fingerprint,
        request,
        userId,
      });
      return deleteContainerWithExecutor({
        containerId,
        event,
        executor,
        userId,
      });
    });
  } catch (error) {
    throw toMutationError(error) ?? error;
  }
}
