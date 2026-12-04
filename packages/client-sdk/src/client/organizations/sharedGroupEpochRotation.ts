import { KeyingVerificationError } from "@tearleads/crypto";
import type { OrganizationReadModelDeltaResponse } from "@tearleads/validators/response";
import { ProjectionDependencyUnavailableError } from "../../data/shared/dependencyUnavailable";
import type { DomainScope } from "../../data/shared/domainScope";
import { runWithSecurityIncidentReporting } from "../../data/shared/securityIncidents";
import type { InternalRuntime } from "../runtime/workflowRuntime";
import type { OrganizationReadModelCoordinator } from "./organizationReadModelCoordinator";
import {
  type OrganizationEnvelopeScan,
  prepareSharedRotationContext,
  type SharedRotationHooks,
} from "./sharedGroupEpochRotationScan";
import {
  groupHasStaleMemberEnvelope,
  INITIAL_SHARED_GROUP_EPOCH_ROTATION_STATE,
  orderStaleGroupIds,
  type SharedGroupEpochRotationEvent,
  type SharedGroupEpochRotationState,
  transitionSharedGroupEpochRotation,
} from "./sharedGroupEpochRotationState";

const MAX_ROTATE_ATTEMPTS = 3;
const SCAN_COOLDOWN_MS = 30_000;

export type SharedOrganizationRotationOutcome =
  | {
      readonly lastReadModelCursor?: string | undefined;
      readonly rotatedGroupIds: readonly string[];
      readonly status: "rotated";
    }
  | { readonly status: "up_to_date" }
  | { readonly failedGroupIds: readonly string[]; readonly status: "failed" }
  | { readonly reason: string; readonly status: "skipped" };

function isRetryableRotationConflict(error: unknown): boolean {
  return (
    error instanceof ProjectionDependencyUnavailableError ||
    (error instanceof Error && error.message === "Group policy update failed")
  );
}

async function isGroupStillStale(input: {
  readonly groupId: string;
  readonly memberEpochs: ReadonlyMap<string, number>;
  readonly readGroups: (
    groupIds?: readonly string[],
  ) => Promise<OrganizationEnvelopeScan | null>;
}): Promise<boolean> {
  const fresh = await input.readGroups([input.groupId]);
  const currentGroup = fresh?.groups[0];
  return Boolean(
    currentGroup &&
      groupHasStaleMemberEnvelope(currentGroup, input.memberEpochs),
  );
}

async function attemptRotateOneGroup(input: {
  readonly groupId: string;
  readonly logError: (message: string | Error, cause?: unknown) => void;
  readonly organizationId: string;
  readonly readModelCoordinator?: OrganizationReadModelCoordinator | undefined;
  readonly rotateGroup: (groupId: string) => Promise<{
    readonly readModel?: OrganizationReadModelDeltaResponse | undefined;
  }>;
  readonly stillCurrent: () => boolean;
}): Promise<{
  readonly cursor?: string | undefined;
  readonly rotated: true;
}> {
  const response = await input.rotateGroup(input.groupId);
  let cursor = response.readModel?.nextCursor;
  if (input.readModelCoordinator && input.stillCurrent()) {
    const presented = await input.readModelCoordinator
      .reconcileAfterOwnMutation(
        input.organizationId,
        response.readModel,
        input.stillCurrent,
      )
      .catch((error: unknown) => {
        input.logError(
          "Failed to refresh read model after shared-group rotation",
          error,
        );
        return undefined;
      });
    if (presented?.readModelCursor) cursor = presented.readModelCursor;
  }
  return { cursor, rotated: true };
}

async function rotateOneStaleGroupWithRetry(input: {
  readonly groupId: string;
  readonly logError: (message: string | Error, cause?: unknown) => void;
  readonly memberEpochs: ReadonlyMap<string, number>;
  readonly organizationId: string;
  readonly readGroups: (
    groupIds?: readonly string[],
  ) => Promise<OrganizationEnvelopeScan | null>;
  readonly readModelCoordinator?: OrganizationReadModelCoordinator | undefined;
  readonly rotateGroup: (groupId: string) => Promise<{
    readonly readModel?: OrganizationReadModelDeltaResponse | undefined;
  }>;
  readonly stillCurrent: () => boolean;
}): Promise<{
  readonly cursor?: string | undefined;
  readonly outcome: "rotated" | "already_current" | "failed";
}> {
  for (let attempt = 0; attempt < MAX_ROTATE_ATTEMPTS; attempt += 1) {
    if (!input.stillCurrent()) return { outcome: "failed" };
    if (attempt > 0 && !(await isGroupStillStale(input))) {
      return { outcome: "already_current" };
    }
    try {
      const result = await attemptRotateOneGroup(input);
      return { cursor: result.cursor, outcome: "rotated" };
    } catch (error) {
      if (error instanceof KeyingVerificationError) throw error;
      if (
        !isRetryableRotationConflict(error) ||
        attempt === MAX_ROTATE_ATTEMPTS - 1
      ) {
        input.logError(
          `Automatic shared-group rotation failed for group ${input.groupId}`,
          error,
        );
        return { outcome: "failed" };
      }
    }
  }
  return { outcome: "failed" };
}

async function rotateStaleGroupsPass(input: {
  readonly logError: (message: string | Error, cause?: unknown) => void;
  readonly onGroupRotated?: ((groupId: string) => void) | undefined;
  readonly onScanComplete?:
    | ((staleGroupIds: readonly string[]) => void)
    | undefined;
  readonly organizationId: string;
  readonly readGroups: (
    groupIds?: readonly string[],
  ) => Promise<OrganizationEnvelopeScan | null>;
  readonly readModelCoordinator?: OrganizationReadModelCoordinator | undefined;
  readonly resolveMemberEpochs: (
    userIds: readonly string[],
  ) => Promise<Map<string, number>>;
  readonly rotateGroup: (groupId: string) => Promise<{
    readonly readModel?: OrganizationReadModelDeltaResponse | undefined;
  }>;
  readonly stillCurrent: () => boolean;
}): Promise<SharedOrganizationRotationOutcome> {
  const scan = await input.readGroups();
  if (!scan) {
    return {
      reason: "Signed-in user is not an active organization admin",
      status: "skipped",
    };
  }
  const uniqueMemberIds = [
    ...new Set(
      scan.groups.flatMap((group) =>
        group.envelopes.map((envelope) => envelope.userId),
      ),
    ),
  ];
  const memberEpochs = await input.resolveMemberEpochs(uniqueMemberIds);
  const staleGroupIds = orderStaleGroupIds(
    scan.groups
      .filter((group) => groupHasStaleMemberEnvelope(group, memberEpochs))
      .map((group) => group.groupId),
    scan.adminGroupId,
    scan.memberGroupId,
  );
  input.onScanComplete?.(staleGroupIds);
  if (staleGroupIds.length === 0) return { status: "up_to_date" };
  const rotatedGroupIds: string[] = [];
  const failedGroupIds: string[] = [];
  let lastReadModelCursor: string | undefined;
  for (const groupId of staleGroupIds) {
    if (!input.stillCurrent()) break;
    const result = await rotateOneStaleGroupWithRetry({
      groupId,
      logError: input.logError,
      memberEpochs,
      organizationId: input.organizationId,
      readGroups: input.readGroups,
      readModelCoordinator: input.readModelCoordinator,
      rotateGroup: input.rotateGroup,
      stillCurrent: input.stillCurrent,
    });
    if (result.outcome === "rotated") {
      rotatedGroupIds.push(groupId);
      if (result.cursor) lastReadModelCursor = result.cursor;
      input.onGroupRotated?.(groupId);
    } else if (result.outcome === "failed") {
      failedGroupIds.push(groupId);
    }
  }
  if (rotatedGroupIds.length > 0) {
    return { lastReadModelCursor, rotatedGroupIds, status: "rotated" };
  }
  return failedGroupIds.length > 0
    ? { failedGroupIds, status: "failed" }
    : { status: "up_to_date" };
}

/**
 * Inspects a shared organization's active groups read-only as an online admin and
 * automatically rotates any group whose member envelopes lag behind a member's
 * verified device-chain `userKeyEpoch` (#3580 Option 4B).
 */
export async function rotateStaleSharedOrganizationGroups(input: {
  readonly hooks?: SharedRotationHooks | undefined;
  readonly onGroupRotated?: ((groupId: string) => void) | undefined;
  readonly onScanComplete?:
    | ((staleGroupIds: readonly string[]) => void)
    | undefined;
  readonly organizationId: string;
  readonly readModelCoordinator?: OrganizationReadModelCoordinator | undefined;
  readonly runtime: InternalRuntime;
  readonly stillCurrent: () => boolean;
}): Promise<SharedOrganizationRotationOutcome> {
  const prepared = prepareSharedRotationContext(input);
  if (!prepared) {
    return {
      reason: "Shared organization rotation prerequisites are unavailable",
      status: "skipped",
    };
  }
  return runWithSecurityIncidentReporting(
    prepared.runtime.util.reportSecurityIncident,
    {
      objectId: input.organizationId,
      objectKind: "principal",
      operation: "organization.shared_group_epoch_rotation",
      organizationId: input.organizationId,
    },
    () =>
      rotateStaleGroupsPass({
        logError: prepared.runtime.util.logError,
        onGroupRotated: input.onGroupRotated,
        onScanComplete: input.onScanComplete,
        organizationId: input.organizationId,
        readGroups: prepared.readGroups,
        readModelCoordinator: input.readModelCoordinator,
        resolveMemberEpochs: prepared.resolveMemberEpochs,
        rotateGroup: prepared.rotateGroup,
        stillCurrent: input.stillCurrent,
      }),
  );
}

interface OrgRotationSlot {
  lastCompletedAt: number | null;
  lastCursor: string | null;
  state: SharedGroupEpochRotationState;
}

const slotsByScope = new WeakMap<DomainScope, Map<string, OrgRotationSlot>>();

function slotFor(scope: DomainScope, organizationId: string): OrgRotationSlot {
  let byOrg = slotsByScope.get(scope);
  if (!byOrg) {
    byOrg = new Map();
    slotsByScope.set(scope, byOrg);
  }
  let slot = byOrg.get(organizationId);
  if (!slot) {
    slot = {
      lastCompletedAt: null,
      lastCursor: null,
      state: INITIAL_SHARED_GROUP_EPOCH_ROTATION_STATE,
    };
    byOrg.set(organizationId, slot);
  }
  return slot;
}

function dispatchSlot(
  slot: OrgRotationSlot,
  event: SharedGroupEpochRotationEvent,
): SharedGroupEpochRotationState {
  slot.state = transitionSharedGroupEpochRotation(slot.state, event);
  return slot.state;
}

function shouldSkipCooldownScan(
  slot: OrgRotationSlot,
  readModelCursor: string | undefined,
  nowMs: number,
): boolean {
  if (slot.lastCompletedAt === null || readModelCursor === undefined) {
    return false;
  }
  return (
    slot.lastCursor === readModelCursor &&
    nowMs - slot.lastCompletedAt < SCAN_COOLDOWN_MS
  );
}

async function executeScheduledPass(input: {
  readonly activeRun: symbol;
  readonly hooks?: SharedRotationHooks | undefined;
  readonly logError: (message: string | Error, cause?: unknown) => void;
  readonly now: () => number;
  readonly organizationId: string;
  readonly readModelCoordinator?: OrganizationReadModelCoordinator | undefined;
  readonly readModelCursor?: string | undefined;
  readonly runtime: InternalRuntime;
  readonly slot: OrgRotationSlot;
  readonly stillCurrent: () => boolean;
}): Promise<void> {
  try {
    const outcome = await rotateStaleSharedOrganizationGroups({
      hooks: input.hooks,
      onGroupRotated: (groupId) =>
        dispatchSlot(input.slot, {
          groupId,
          run: input.activeRun,
          type: "group_rotated",
        }),
      onScanComplete: (groupIds) =>
        dispatchSlot(input.slot, {
          groupIds,
          run: input.activeRun,
          type: "scan_complete",
        }),
      organizationId: input.organizationId,
      readModelCoordinator: input.readModelCoordinator,
      runtime: input.runtime,
      stillCurrent: input.stillCurrent,
    });
    if (outcome.status === "rotated" || outcome.status === "up_to_date") {
      input.slot.lastCompletedAt = input.now();
      input.slot.lastCursor =
        outcome.status === "rotated" && outcome.lastReadModelCursor
          ? outcome.lastReadModelCursor
          : (input.readModelCursor ?? input.slot.lastCursor);
    }
  } catch (error) {
    input.logError("Automatic shared-group epoch rotation failed", error);
  }
}

/**
 * Schedules non-blocking automatic stale-epoch rotation for one shared
 * organization, serialized per `(DomainScope, organizationId)` with an explicit
 * state machine that holds the active worker promise inside the state itself.
 */
export function scheduleSharedOrganizationEpochRotation(input: {
  readonly hooks?: SharedRotationHooks | undefined;
  readonly organizationId: string;
  readonly readModelCoordinator?: OrganizationReadModelCoordinator | undefined;
  readonly readModelCursor?: string | undefined;
  readonly runtime: InternalRuntime;
}): Promise<void> {
  const snapshot = input.runtime.workflowInput();
  const domainScope = snapshot.state?.domainScope;
  const sessionGeneration = input.runtime.sessionGeneration;
  if (
    !domainScope ||
    !input.organizationId ||
    !snapshot.auth.isAuthenticated ||
    !snapshot.state.online ||
    !snapshot.auth.defaultOrganizationId ||
    input.organizationId === snapshot.auth.defaultOrganizationId
  ) {
    return Promise.resolve();
  }
  const now = input.hooks?.now ?? Date.now;
  const slot = slotFor(domainScope, input.organizationId);
  if (slot.state.status !== "idle") {
    dispatchSlot(slot, { type: "coalesce" });
    return slot.state.work;
  }
  if (shouldSkipCooldownScan(slot, input.readModelCursor, now())) {
    return Promise.resolve();
  }
  const initialRun = Symbol("shared-group-epoch-rotation");
  const stillCurrent = () => {
    const live = input.runtime.workflowInput();
    return (
      input.runtime.sessionGeneration === sessionGeneration &&
      live.state.domainScope === domainScope &&
      live.auth.isAuthenticated &&
      live.state.online
    );
  };
  let activeRun = initialRun;
  const work = (async () => {
    await Promise.resolve();
    try {
      while (stillCurrent()) {
        await executeScheduledPass({
          activeRun,
          hooks: input.hooks,
          logError: snapshot.util.logError,
          now,
          organizationId: input.organizationId,
          readModelCoordinator: input.readModelCoordinator,
          readModelCursor: input.readModelCursor,
          runtime: input.runtime,
          slot,
          stillCurrent,
        });
        const nextRun = stillCurrent()
          ? Symbol("shared-group-epoch-rotation-rescan")
          : undefined;
        const nextState = dispatchSlot(slot, {
          nextRun,
          run: activeRun,
          type: "finish",
        });
        if (nextState.status !== "scanning" || nextState.run !== nextRun) break;
        activeRun = nextRun;
      }
    } finally {
      dispatchSlot(slot, { run: activeRun, type: "reset" });
    }
  })();
  dispatchSlot(slot, { run: initialRun, type: "request", work });
  return work;
}
