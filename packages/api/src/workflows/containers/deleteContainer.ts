import type {
  ApiDatabase,
  DatabaseTransaction,
} from "@tearleads/api-shared/postgres";
import {
  normalizeContainerDeleteAccessEventBody,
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
import { loadHistoricalPrincipalPoliciesForAccessPaths } from "./writerProjection/principalPolicies";

async function resolveDeletePath(input: {
  readonly containerId: string;
  readonly executor: DatabaseTransaction;
  readonly userId: string;
}) {
  const context = createContainerWriterProjectionContext(input.executor);
  try {
    const { verifiedPath } = await resolveContainerAccessProjection({
      ...input,
      context,
      minimumAccessLevel: "admin",
    });
    const target = verifiedPath.at(-1);
    if (!target) {
      throw new DeleteContainerError("Container not found", 404);
    }
    return { target, verifiedPath };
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
  readonly executor: DatabaseTransaction;
  readonly verifiedPath: readonly VerifiedContainerAccessManifest[];
}): Promise<void> {
  const { containerId, event, executor, verifiedPath } = input;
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
    principalPolicies: await loadHistoricalPrincipalPoliciesForAccessPaths(
      executor,
      [verifiedPath],
      [],
    ),
  });
  if (!verified.ok) throw verified.error;
}

async function deleteContainerWithExecutor(input: {
  readonly containerId: string;
  readonly event?: VerifiedAccessEvent | undefined;
  readonly requiredAncestorId?: string | undefined;
  readonly executor: DatabaseTransaction;
  readonly userId: string;
}): Promise<DeleteContainerOutcome> {
  const initial = await resolveDeletePath(input);
  await lockContainerDeletion(input.executor, initial.target.state);
  const { target, verifiedPath } = await resolveDeletePath(input);
  if (target.state.organizationId !== initial.target.state.organizationId) {
    throw new DeleteContainerError("Container organization mismatch", 409);
  }
  if (
    input.requiredAncestorId !== undefined &&
    !verifiedPath.some(
      (head) => head.state.containerId === input.requiredAncestorId,
    )
  ) {
    throw new DeleteContainerError(
      "Container moved outside the requested purge subtree",
      409,
    );
  }
  const { event, executor } = input;
  if (event) {
    await assertEventDeletes({ ...input, event, verifiedPath });
    await runConflictBoundary(() =>
      storeVerifiedAccessEventInTransaction(event, executor),
    );
  }
  return commitContainerDeletion({
    executor,
    userId: input.userId,
    verifiedPath,
  });
}

export interface DeleteContainerInput {
  readonly containerId: string;
  readonly requiredAncestorId?: string | undefined;
  readonly userId: string;
}

export async function deleteContainer(
  db: ApiDatabase,
  input: DeleteContainerInput,
): Promise<DeleteContainerOutcome> {
  if (!isCanonicalLowercaseUuid(input.containerId)) {
    throw new DeleteContainerError("Invalid containerId", 400);
  }
  if (
    input.requiredAncestorId !== undefined &&
    !isCanonicalLowercaseUuid(input.requiredAncestorId)
  ) {
    throw new DeleteContainerError("Invalid requiredAncestorId", 400);
  }
  return db.transaction((tx) =>
    deleteContainerWithExecutor({
      ...input,
      executor: tx,
    }),
  );
}

export interface DeleteSignedContainerInput {
  readonly containerId: string;
  readonly fingerprint: string;
  readonly request: ContainerDeleteRequest;
  readonly userId: string;
}

/** Deletes a container by the event an admin signed, and keeps the event. */
export async function deleteSignedContainer(
  db: ApiDatabase,
  input: DeleteSignedContainerInput,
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
