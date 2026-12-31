import type { AccessEventType } from "@tearleads/crypto";
import type { ContainerMutationRequest } from "@tearleads/validators/request";
import type {
  ContainerMutationResponse,
  ContainerRotationResponse,
  OrganizationReadModelDeltaResponse,
} from "@tearleads/validators/response";
import { isUuidV4String } from "@tearleads/validators/util";
import { readProjectionAccessEvent } from "../../../keyingProjectionRecords";
import { assertOrganizationCanSync } from "../../billing/organizationSyncEligibility";
import { loadCommittedReadModelDeltaInTransaction } from "../../organizations/readModel/readModelMutationDelta";
import {
  CarriedRekeyStageError,
  loadStagedCarriedRekeyPrelockScope,
  promoteStagedCarriedRekeysForRotationInTransaction,
  toContainerMutationErrorFromStageError,
} from "../carriedRekeyStages";
import { createContainerWriterProjectionContext } from "../writerProjection";
import {
  ContainerMutationError,
  mutationShapeError,
  toMutationError,
} from "./errors";
import { rekeyContainerOutcome } from "./rekeyContainer";
import { assertCarriedRekeysBelowRotations } from "./shared/carriedRekeyAncestry";
import { assertGrantedPathsCurrentBelowRotations } from "./shared/grantedPathCurrency";
import {
  mutateContainerWithExecutorOutcome,
  prelockContainerMutationBatch,
} from "./shared/mutationRunner";
import type {
  ApiDatabase,
  AppliedContainerRekey,
  ContainerMutationContext,
  MutateContainerInput,
  MutateContainerRotationInput,
  MutateContainerWithExecutorInput,
} from "./types";

export { assertOrganizationCarriedRekeyCap } from "./shared/carriedRekeyCap";
export { assertContainerPathEdges } from "./shared/manifests";
export type { AppliedContainerRekey, MutateContainerRotationInput };
export { ContainerMutationError };

/**
 * A committed rotation, plus the moved container's previous parent and the
 * caller's read-model delta when its held cursor earned one.
 */
export interface ContainerRotationOutcome {
  readonly ancestorIds: readonly string[];
  readonly carriedAncestorIdsByContainerId?: Readonly<
    Record<string, readonly string[]>
  >;
  readonly previousAncestorIds?: readonly string[] | undefined;
  readonly previousParentId: string | null | undefined;
  readonly readModel?: OrganizationReadModelDeltaResponse | undefined;
  readonly response: ContainerRotationResponse;
}

export async function applyContainerRekeys(input: {
  readonly additionalOrganizationIds?: readonly string[] | undefined;
  readonly executor: MutateContainerWithExecutorInput["executor"];
  readonly fingerprint: string;
  readonly requests?: readonly ContainerMutationRequest[] | undefined;
  readonly userId: string;
}): Promise<AppliedContainerRekey[]> {
  if (
    (!input.requests || input.requests.length === 0) &&
    (!input.additionalOrganizationIds ||
      input.additionalOrganizationIds.length === 0)
  ) {
    return [];
  }

  // Document/blob writes call this before resolving current container heads and
  // KEK targets. A retry can carry the same signed container.rekey that would
  // have gone through /rekey, then validate the actual write against the new
  // head in this transaction; if the write later fails, the rekey rolls back too.
  const context: ContainerMutationContext = {
    executor: input.executor,
    manifestHeadByContainerId: new Map(),
    verifiedManifestByHash: new Map(),
    writerProjectionContext: createContainerWriterProjectionContext(
      input.executor,
    ),
  };
  await prelockContainerMutationBatch(
    context,
    (input.requests ?? []).map((request) => ({
      expectedEventType: "container.rekey",
      fingerprint: input.fingerprint,
      request,
      userId: input.userId,
    })),
    input.additionalOrganizationIds,
  );

  const applied: AppliedContainerRekey[] = [];
  for (const request of input.requests ?? []) {
    const outcome = await rekeyContainerOutcome({
      context,
      executor: input.executor,
      fingerprint: input.fingerprint,
      request,
      userId: input.userId,
    });
    await assertOrganizationCanSync(
      input.executor,
      outcome.response.organizationId,
      input.userId,
    );
    applied.push({
      ancestorIds: outcome.ancestorIds,
      request,
      response: outcome.response,
    });
  }
  // An inline repair is a rotation like any other, held to the same carried-
  // rekey cap. The write's flat list carries the descendants it strands; one
  // that owes more than fits is refused, and the SDK commits them standalone.
  await assertGrantedPathsCurrentBelowRotations({
    executor: input.executor,
    rotated: applied.map(({ response }) => response),
  });
  return applied;
}

/** Event types that mint a new key epoch and so re-stale every descendant. */
const ROTATING_EVENT_TYPES: ReadonlySet<AccessEventType> =
  new Set<AccessEventType>([
    "container.move",
    "container.rekey",
    "container.revoke",
  ]);

async function runCarriedRotationBatchInTransaction(input: {
  readonly applyCarried: (args: {
    readonly context: ContainerMutationContext;
    readonly response: ContainerMutationResponse;
  }) => Promise<{
    readonly carriedAncestorIdsByContainerId: Readonly<
      Record<string, readonly string[]>
    >;
    readonly carriedResponses: ContainerMutationResponse[];
  }>;
  readonly expectedEventType: AccessEventType;
  readonly prelock: (context: ContainerMutationContext) => Promise<void>;
  readonly target: MutateContainerInput;
  readonly tx: MutateContainerWithExecutorInput["executor"];
  readonly userId: string;
}): Promise<ContainerRotationOutcome> {
  const { target, tx } = input;
  const context: ContainerMutationContext = {
    executor: tx,
    manifestHeadByContainerId: new Map(),
    verifiedManifestByHash: new Map(),
    writerProjectionContext: createContainerWriterProjectionContext(tx),
  };
  await input.prelock(context);
  const { ancestorIds, previousAncestorIds, previousParentId, response } =
    await mutateContainerWithExecutorOutcome({
      ...target,
      context,
      executor: tx,
    });
  const { carriedAncestorIdsByContainerId, carriedResponses } =
    await input.applyCarried({ context, response });
  await assertGrantedPathsCurrentBelowRotations({
    executor: tx,
    revokerUserId:
      input.expectedEventType === "container.revoke" ? input.userId : undefined,
    rotated: [response, ...carriedResponses],
  });
  return {
    ancestorIds,
    carriedAncestorIdsByContainerId,
    ...(previousAncestorIds === undefined ? {} : { previousAncestorIds }),
    previousParentId,
    response: { ...response, containerRekeys: carriedResponses },
  };
}

async function mutateContainerRotationWithStageInTransaction(input: {
  readonly carriedRekeyStageId: string;
  readonly expectedEventType: AccessEventType;
  readonly fingerprint: string;
  readonly target: MutateContainerInput;
  readonly tx: MutateContainerWithExecutorInput["executor"];
  readonly userId: string;
}): Promise<ContainerRotationOutcome> {
  const { carriedRekeyStageId, target, tx } = input;
  const targetContainerId = target.expectedContainerId;
  if (!targetContainerId) {
    throw mutationShapeError(
      "Container rotation stage requires a target container id",
    );
  }
  // Plain unlocked read before prelock so group -> organization locks are
  // acquired in canonical order before locking `carried_rekey_stages`.
  const stageScope = await loadStagedCarriedRekeyPrelockScope(tx, {
    expectedTarget: {
      targetContainerId,
      targetKind: "container_rotation",
    },
    ownerUserId: input.userId,
    stageId: carriedRekeyStageId,
  });
  return runCarriedRotationBatchInTransaction({
    applyCarried: ({ context, response }) =>
      promoteStagedCarriedRekeysForRotationInTransaction({
        context,
        executor: tx,
        fingerprint: input.fingerprint,
        rotatedResponse: response,
        stageId: carriedRekeyStageId,
        userId: input.userId,
      }),
    expectedEventType: input.expectedEventType,
    prelock: (context) =>
      prelockContainerMutationBatch(
        context,
        [target],
        [stageScope.organizationId],
        stageScope.groupIds,
      ),
    target,
    tx,
    userId: input.userId,
  });
}

function parseRotationCarriedRekeyStageId(input: {
  readonly carriedRekeyStageId: unknown;
  readonly containerRekeysLength: number;
  readonly rotates: boolean;
}): string | undefined {
  if (input.carriedRekeyStageId === undefined) {
    return undefined;
  }
  if (!input.rotates) {
    throw mutationShapeError(
      "Only a rotation may promote a carried rekey stage",
    );
  }
  if (
    typeof input.carriedRekeyStageId !== "string" ||
    !isUuidV4String(input.carriedRekeyStageId)
  ) {
    throw mutationShapeError("Invalid carriedRekeyStageId");
  }
  if (input.containerRekeysLength > 0) {
    throw mutationShapeError(
      "Cannot combine inline containerRekeys with carriedRekeyStageId",
    );
  }
  return input.carriedRekeyStageId;
}

async function mutateContainerRotationInlineInTransaction(input: {
  readonly containerRekeys: readonly ContainerMutationRequest[];
  readonly expectedEventType: AccessEventType;
  readonly fingerprint: string;
  readonly target: MutateContainerInput;
  readonly tx: MutateContainerWithExecutorInput["executor"];
  readonly userId: string;
}): Promise<ContainerRotationOutcome> {
  const { containerRekeys, target, tx } = input;
  const carried = containerRekeys.map(
    (carriedRequest): MutateContainerInput => ({
      expectedEventType: "container.rekey",
      fingerprint: input.fingerprint,
      request: carriedRequest,
      userId: input.userId,
    }),
  );
  const carriedContainerIds = containerRekeys.map(
    (carriedRequest) =>
      readProjectionAccessEvent(
        carriedRequest.event,
        "Carried container rekey event",
        mutationShapeError,
      ).objectId,
  );
  // The request's own ids say whether it carries the container it rotates;
  // no lookup, so nothing is learned by asking.
  if (carriedContainerIds.includes(target.expectedContainerId ?? "")) {
    throw new ContainerMutationError(
      "Carried container rekey is not below the rotated container",
      409,
    );
  }
  return runCarriedRotationBatchInTransaction({
    applyCarried: async ({ context, response }) => {
      // Each carried rekey must sit below the rotated container. Checked once
      // the rotation itself is authorized, so an unrelated caller cannot use
      // the refusal to learn the tree, and before any carried entry is written.
      await assertCarriedRekeysBelowRotations({
        carriedContainerIds,
        executor: tx,
        rotatedContainerIds: [response.containerId],
      });
      return applyCarriedContainerRekeys({ carried, context, executor: tx });
    },
    expectedEventType: input.expectedEventType,
    prelock: (context) =>
      prelockContainerMutationBatch(context, [target, ...carried]),
    target,
    tx,
    userId: input.userId,
  });
}

/**
 * One rotation and the descendant rekeys it carries, in one transaction. The
 * carried rekeys apply after the rotation, parent-first, so each pins the epoch
 * its parent was just given; then nothing above a directly granted container
 * may be left stale, or the whole rotation rolls back.
 */
async function mutateContainerRotationInTransaction(
  tx: MutateContainerWithExecutorInput["executor"],
  input: MutateContainerRotationInput,
): Promise<ContainerRotationOutcome> {
  const {
    carriedRekeyStageId: rawStageId,
    containerRekeys = [],
    ...request
  } = input.request;
  const rotates = ROTATING_EVENT_TYPES.has(input.expectedEventType);
  // Create and share validate with the loose mutation schema, which keeps
  // unknown keys, so this one can arrive as anything at all.
  if (!Array.isArray(containerRekeys)) {
    throw mutationShapeError("Container rekeys must be a list");
  }
  if (containerRekeys.length > 0 && !rotates) {
    throw mutationShapeError("Only a rotation may carry container rekeys");
  }
  const target: MutateContainerInput = { ...input, request };
  const carriedRekeyStageId = parseRotationCarriedRekeyStageId({
    carriedRekeyStageId: rawStageId,
    containerRekeysLength: containerRekeys.length,
    rotates,
  });
  if (carriedRekeyStageId !== undefined) {
    return mutateContainerRotationWithStageInTransaction({
      carriedRekeyStageId,
      expectedEventType: input.expectedEventType,
      fingerprint: input.fingerprint,
      target,
      tx,
      userId: input.userId,
    });
  }
  if (containerRekeys.length === 0) {
    const outcome = await mutateContainerWithExecutorOutcome({
      ...target,
      executor: tx,
    });
    if (rotates) {
      await assertGrantedPathsCurrentBelowRotations({
        executor: tx,
        revokerUserId:
          input.expectedEventType === "container.revoke"
            ? input.userId
            : undefined,
        rotated: [outcome.response],
      });
    }
    return outcome;
  }

  return mutateContainerRotationInlineInTransaction({
    containerRekeys,
    expectedEventType: input.expectedEventType,
    fingerprint: input.fingerprint,
    target,
    tx,
    userId: input.userId,
  });
}

async function applyCarriedContainerRekeys(input: {
  readonly carried: readonly MutateContainerInput[];
  readonly context: ContainerMutationContext;
  readonly executor: MutateContainerWithExecutorInput["executor"];
}) {
  const carriedResponses: ContainerMutationResponse[] = [];
  const carriedAncestorIdsByContainerId: Record<string, readonly string[]> = {};
  for (const carriedInput of input.carried) {
    const carriedOutcome = await rekeyContainerOutcome({
      context: input.context,
      executor: input.executor,
      fingerprint: carriedInput.fingerprint,
      request: carriedInput.request,
      userId: carriedInput.userId,
    });
    carriedResponses.push(carriedOutcome.response);
    carriedAncestorIdsByContainerId[carriedOutcome.response.containerId] =
      carriedOutcome.ancestorIds;
  }
  return { carriedAncestorIdsByContainerId, carriedResponses };
}

export async function runContainerMutationWorkflow(
  db: ApiDatabase,
  input: MutateContainerRotationInput,
): Promise<ContainerRotationOutcome> {
  try {
    return await db.transaction(async (tx) => {
      const outcome = await mutateContainerRotationInTransaction(tx, input);
      // Public mutation boundary (registration bootstraps its own org via the
      // lower-level handlers directly, so it is not gated here).
      await assertOrganizationCanSync(
        tx,
        outcome.response.organizationId,
        input.userId,
      );
      const readModel = await loadCommittedReadModelDeltaInTransaction({
        heldCursor: input.readModelCursor,
        organizationId: outcome.response.organizationId,
        sessionUserId: input.userId,
        tx,
      });
      return readModel ? { ...outcome, readModel } : outcome;
    });
  } catch (error) {
    if (error instanceof CarriedRekeyStageError) {
      throw toContainerMutationErrorFromStageError(error);
    }
    const mutationError = toMutationError(error);
    if (mutationError) {
      throw mutationError;
    }

    throw error;
  }
}
