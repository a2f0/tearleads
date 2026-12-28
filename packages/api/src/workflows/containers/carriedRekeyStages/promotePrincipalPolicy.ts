import type { DatabaseTransaction } from "@tearleads/api-shared/postgres";
import {
  carriedRekeyStageEntries,
  carriedRekeyStages,
} from "@tearleads/api-shared/schema";
import type { ContainerMutationRequest } from "@tearleads/validators/request";
import type { ContainerMutationResponse } from "@tearleads/validators/response";
import { MAX_STAGED_CARRIED_REKEYS_CHUNK } from "@tearleads/validators/util";
import { and, eq, inArray } from "drizzle-orm";
import { ContainerMutationError } from "../mutations/errors";
import { rekeyContainerOutcome } from "../mutations/rekeyContainer";
import { assertCarriedRekeysBelowRotations } from "../mutations/shared/carriedRekeyAncestry";
import { readContainerKeyEpoch } from "../mutations/shared/containerKekRecords";
import { mutateContainerWithExecutorOutcome } from "../mutations/shared/mutationRunner";
import type {
  ContainerMutationContext,
  MutateContainerInput,
} from "../mutations/types";
import { carriedRekeyStageIncomplete, carriedRekeyStageStale } from "./errors";
import {
  lockAndValidateStageForPromotion,
  parseStagedMutationRequest,
} from "./promoteShared";
import {
  type CommittingParentHead,
  computeStaleStageContainerIds,
  type StagedCarriedRekeyEntryMetadata,
} from "./staleness";

export type PrincipalRematerializationAppliedItem =
  | {
      readonly expectedEventType: MutateContainerInput["expectedEventType"];
      readonly kind: "inline";
      readonly request: ContainerMutationRequest;
      readonly response: ContainerMutationResponse;
    }
  | {
      readonly containerId: string;
      readonly expectedEventType: "container.rekey";
      readonly kind: "staged";
      readonly manifestHash: string;
      readonly response: ContainerMutationResponse;
    };

type ScheduleItem =
  | {
      readonly containerId: string;
      readonly input: MutateContainerInput;
      readonly kind: "inline";
      readonly parentId: string | null;
    }
  | {
      readonly containerId: string;
      readonly entry: StagedCarriedRekeyEntryMetadata;
      readonly kind: "staged";
      readonly parentId: string;
    };

function inlineParentContainerId(
  request: ContainerMutationRequest,
): string | null {
  if (request.parentKekRef) {
    return request.parentKekRef.containerId;
  }
  const path = request.previousContainerPathRefs;
  if (path && path.length >= 2) {
    return path[path.length - 2]?.containerId ?? null;
  }
  return null;
}

function collectScheduleItems(
  inlineInputs: readonly MutateContainerInput[],
  stagedEntries: readonly StagedCarriedRekeyEntryMetadata[],
): {
  readonly itemByContainerId: Map<string, ScheduleItem>;
  readonly items: ScheduleItem[];
} {
  const items: ScheduleItem[] = [];
  const itemByContainerId = new Map<string, ScheduleItem>();
  for (const entry of inlineInputs) {
    const containerId = entry.expectedContainerId;
    if (!containerId) {
      throw new ContainerMutationError(
        "Principal policy container rematerialization is missing containerId",
        409,
      );
    }
    if (itemByContainerId.has(containerId)) {
      throw new ContainerMutationError(
        "Principal policy container rematerialization has duplicate containerId",
        409,
      );
    }
    const item: ScheduleItem = {
      containerId,
      input: entry,
      kind: "inline",
      parentId: inlineParentContainerId(entry.request),
    };
    items.push(item);
    itemByContainerId.set(containerId, item);
  }
  for (const entry of stagedEntries) {
    if (itemByContainerId.has(entry.containerId)) {
      throw new ContainerMutationError(
        "Principal policy container rematerialization duplicates staged container",
        409,
      );
    }
    const item: ScheduleItem = {
      containerId: entry.containerId,
      entry,
      kind: "staged",
      parentId: entry.expectedParentContainerId,
    };
    items.push(item);
    itemByContainerId.set(entry.containerId, item);
  }
  return { itemByContainerId, items };
}

function emitItemWithAncestors(input: {
  readonly emitted: Set<string>;
  readonly item: ScheduleItem;
  readonly itemByContainerId: ReadonlyMap<string, ScheduleItem>;
  readonly schedule: ScheduleItem[];
}): void {
  const chain: ScheduleItem[] = [];
  const visiting = new Set<string>();
  let current: ScheduleItem | undefined = input.item;
  while (current && !input.emitted.has(current.containerId)) {
    if (visiting.has(current.containerId)) {
      throw new ContainerMutationError(
        "Carried rekey stage contains a cyclic parent reference",
        409,
      );
    }
    visiting.add(current.containerId);
    chain.push(current);
    current =
      current.parentId !== null
        ? input.itemByContainerId.get(current.parentId)
        : undefined;
  }
  for (let index = chain.length - 1; index >= 0; index -= 1) {
    const node = chain[index];
    if (!node) continue;
    input.emitted.add(node.containerId);
    input.schedule.push(node);
  }
}

/**
 * Topologically orders inline direct rematerializations and staged carried
 * descendant rekeys parent-first, pulling each inline item's unemitted
 * ancestors immediately before it so interleaved hierarchies
 * (`direct -> staged -> direct`) commit every parent before its children while
 * keeping inline submission order and staged `seqIndex` order intact.
 */
function buildInterleavedExecutionSchedule(
  inlineInputs: readonly MutateContainerInput[],
  stagedEntries: readonly StagedCarriedRekeyEntryMetadata[],
): ScheduleItem[] {
  const { itemByContainerId, items } = collectScheduleItems(
    inlineInputs,
    stagedEntries,
  );
  const emitted = new Set<string>();
  const schedule: ScheduleItem[] = [];
  for (const item of items) {
    emitItemWithAncestors({ emitted, item, itemByContainerId, schedule });
  }
  return schedule;
}

function buildInlineCommittingParents(
  inlineInputs: readonly MutateContainerInput[],
): Map<string, CommittingParentHead> {
  const parents = new Map<string, CommittingParentHead>();
  for (const input of inlineInputs) {
    const containerId = input.expectedContainerId;
    if (!containerId) continue;
    const keyEpoch = readContainerKeyEpoch(input.request.keyEpoch, "keyEpoch");
    parents.set(containerId, {
      keyEpochId: keyEpoch.id,
      manifestHash: input.request.expectedManifestHash,
      parentContainerId: inlineParentContainerId(input.request),
    });
  }
  return parents;
}

async function loadStagedRequestsForWindow(
  executor: DatabaseTransaction,
  stageId: string,
  containerIds: readonly string[],
): Promise<Map<string, ContainerMutationRequest>> {
  const requestByContainerId = new Map<string, ContainerMutationRequest>();
  if (containerIds.length === 0) {
    return requestByContainerId;
  }
  const rows = await executor
    .select({
      containerId: carriedRekeyStageEntries.containerId,
      mutationRequest: carriedRekeyStageEntries.mutationRequest,
    })
    .from(carriedRekeyStageEntries)
    .where(
      and(
        eq(carriedRekeyStageEntries.stageId, stageId),
        inArray(carriedRekeyStageEntries.containerId, [...containerIds]),
      ),
    );
  for (const row of rows) {
    requestByContainerId.set(
      row.containerId,
      parseStagedMutationRequest(row.mutationRequest),
    );
  }
  return requestByContainerId;
}

async function executeScheduleItem(input: {
  readonly context: ContainerMutationContext;
  readonly executor: DatabaseTransaction;
  readonly fingerprint: string;
  readonly item: ScheduleItem;
  readonly requestByContainerId: ReadonlyMap<string, ContainerMutationRequest>;
  readonly userId: string;
}): Promise<PrincipalRematerializationAppliedItem> {
  const { context, executor, fingerprint, item, requestByContainerId, userId } =
    input;
  if (item.kind === "inline") {
    const outcome = await mutateContainerWithExecutorOutcome({
      ...item.input,
      context,
      executor,
    });
    return {
      expectedEventType: item.input.expectedEventType,
      kind: "inline",
      request: item.input.request,
      response: outcome.response,
    };
  }
  const request = requestByContainerId.get(item.containerId);
  if (!request) {
    throw carriedRekeyStageIncomplete([item.containerId]);
  }
  const outcome = await rekeyContainerOutcome({
    context,
    expectedContainerId: item.containerId,
    executor,
    fingerprint,
    request,
    userId,
  });
  return {
    containerId: item.containerId,
    expectedEventType: "container.rekey",
    kind: "staged",
    manifestHash: item.entry.expectedManifestHash,
    response: outcome.response,
  };
}

async function executeInterleavedSchedule(input: {
  readonly context: ContainerMutationContext;
  readonly executor: DatabaseTransaction;
  readonly fingerprint: string;
  readonly schedule: readonly ScheduleItem[];
  readonly stageId: string;
  readonly userId: string;
}): Promise<PrincipalRematerializationAppliedItem[]> {
  const { context, executor, fingerprint, schedule, stageId, userId } = input;
  const appliedItems: PrincipalRematerializationAppliedItem[] = [];
  let cursor = 0;
  while (cursor < schedule.length) {
    const stagedWindowIds: string[] = [];
    let windowEnd = cursor;
    while (
      windowEnd < schedule.length &&
      stagedWindowIds.length < MAX_STAGED_CARRIED_REKEYS_CHUNK
    ) {
      const item = schedule[windowEnd];
      if (item?.kind === "staged") {
        stagedWindowIds.push(item.containerId);
      }
      windowEnd += 1;
    }

    const requestByContainerId = await loadStagedRequestsForWindow(
      executor,
      stageId,
      stagedWindowIds,
    );
    for (let index = cursor; index < windowEnd; index += 1) {
      const item = schedule[index];
      if (!item) continue;
      appliedItems.push(
        await executeScheduleItem({
          context,
          executor,
          fingerprint,
          item,
          requestByContainerId,
          userId,
        }),
      );
    }
    cursor = windowEnd;
  }
  return appliedItems;
}

/**
 * Promotes a locked carried-rekey stage interleaved with a group principal
 * policy's direct container rematerializations, streaming staged requests in
 * bounded `MAX_STAGED_CARRIED_REKEYS_CHUNK`-row windows and deleting the stage
 * row inside the committing transaction.
 */
export async function promoteStagedCarriedRekeysForPrincipalPolicyInTransaction(input: {
  readonly context: ContainerMutationContext;
  readonly executor: DatabaseTransaction;
  readonly fingerprint: string;
  readonly inlineInputs: readonly MutateContainerInput[];
  readonly now?: Date | undefined;
  readonly organizationId: string;
  readonly principalId: string;
  readonly requiredContainerIds: ReadonlySet<string>;
  readonly rotatedContainerIds: readonly string[];
  readonly stageId: string;
  readonly userId: string;
}): Promise<{
  readonly appliedItems: PrincipalRematerializationAppliedItem[];
  readonly stagedCount: number;
}> {
  const {
    context,
    executor,
    fingerprint,
    inlineInputs,
    organizationId,
    principalId,
    requiredContainerIds,
    rotatedContainerIds,
    stageId,
    userId,
  } = input;
  const { entries, stage } = await lockAndValidateStageForPromotion(executor, {
    expectedOrganizationId: organizationId,
    expectedTarget: {
      organizationId,
      targetKind: "principal_policy",
      targetPrincipalId: principalId,
    },
    now: input.now,
    ownerUserId: userId,
    stageId,
  });

  if (
    stage.expectedContainerIds.some((containerId) =>
      requiredContainerIds.has(containerId),
    )
  ) {
    throw new ContainerMutationError(
      "Principal policy rotates a container twice",
      409,
    );
  }
  await assertCarriedRekeysBelowRotations({
    carriedContainerIds: stage.expectedContainerIds,
    executor,
    rotatedContainerIds,
  });

  const staleContainerIds = await computeStaleStageContainerIds({
    committingParents: buildInlineCommittingParents(inlineInputs),
    entries,
    executor,
    mode: "promote",
    stage,
  });
  if (staleContainerIds.length > 0) {
    throw carriedRekeyStageStale(staleContainerIds);
  }

  const schedule = buildInterleavedExecutionSchedule(inlineInputs, entries);
  const appliedItems = await executeInterleavedSchedule({
    context,
    executor,
    fingerprint,
    schedule,
    stageId: stage.id,
    userId,
  });

  await executor
    .delete(carriedRekeyStages)
    .where(eq(carriedRekeyStages.id, stage.id));

  return { appliedItems, stagedCount: entries.length };
}
