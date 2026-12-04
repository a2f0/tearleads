import { KeyingVerificationError } from "@tearleads/crypto";
import type { OrganizationReadModelDeltaResponse } from "@tearleads/validators/response";
import { ProjectionDependencyUnavailableError } from "../../data/shared/dependencyUnavailable";
import type { DomainScope } from "../../data/shared/domainScope";
import { runWithSecurityIncidentReporting } from "../../data/shared/securityIncidents";
import type { InternalRuntime } from "../runtime/workflowRuntime";
import type { OrganizationReadModelCoordinator } from "./organizationReadModelCoordinator";
import {
  type OrganizationEnvelopeScanResult,
  prepareSharedRotationContext,
  type SharedRotationHooks,
  selectStaleGroupsForScan,
} from "./sharedGroupEpochRotationScan";
import {
  type CompletedPassSummary,
  groupHasStaleMemberEnvelope,
  INITIAL_SHARED_GROUP_EPOCH_ROTATION_STATE,
  type SharedGroupEpochRotationEvent,
  type SharedGroupEpochRotationState,
  shouldSkipCooldownScan,
  transitionSharedGroupEpochRotation,
} from "./sharedGroupEpochRotationState";

const MAX_ROTATE_ATTEMPTS = 3;

export type SharedOrganizationRotationOutcome =
  | {
      readonly failedGroupIds?: readonly string[] | undefined;
      readonly lastReadModelCursor?: string | undefined;
      readonly rotatedGroupIds: readonly string[];
      readonly status: "rotated";
    }
  | { readonly status: "up_to_date" }
  | { readonly status: "aborted" }
  | { readonly failedGroupIds: readonly string[]; readonly status: "failed" }
  | { readonly reason: string; readonly status: "skipped" };

function isRetryableRotationConflict(error: unknown): boolean {
  return (
    error instanceof ProjectionDependencyUnavailableError ||
    (error instanceof Error && error.message === "Group policy update failed")
  );
}

interface GroupRotationIO {
  readonly logError: (message: string | Error, cause?: unknown) => void;
  readonly organizationId: string;
  readonly readGroups: (
    groupIds?: readonly string[],
  ) => Promise<OrganizationEnvelopeScanResult>;
  readonly readModelCoordinator?: OrganizationReadModelCoordinator | undefined;
  readonly rotateGroup: (groupId: string) => Promise<{
    readonly readModel?: OrganizationReadModelDeltaResponse | undefined;
  }>;
  readonly stillCurrent: () => boolean;
}

type GroupStalenessRecheck = "stale" | "already_current" | "retry" | "aborted";

async function recheckGroupStaleness(
  input: Pick<GroupRotationIO, "readGroups" | "stillCurrent"> & {
    readonly groupId: string;
    readonly memberEpochs: ReadonlyMap<string, number>;
  },
): Promise<GroupStalenessRecheck> {
  const fresh = await input.readGroups([input.groupId]);
  if (!input.stillCurrent()) return "aborted";
  if (fresh.status === "not_admin") return "aborted";
  // Superseded authority or unavailable policy resolver must NEVER fail open
  // as already_current; retry (or mark failed once attempts are exhausted).
  if (fresh.status !== "ok") return "retry";
  if (fresh.unreadableGroupIds.includes(input.groupId)) return "retry";
  const currentGroup = fresh.groups.find(
    (group) => group.groupId === input.groupId,
  );
  if (!currentGroup) {
    // Omitted cleanly from groupHeads without being unreadable -> group removed.
    return "already_current";
  }
  return groupHasStaleMemberEnvelope(currentGroup, input.memberEpochs)
    ? "stale"
    : "already_current";
}

async function attemptRotateOneGroup(
  input: Omit<GroupRotationIO, "readGroups"> & { readonly groupId: string },
): Promise<{
  readonly cursor?: string | undefined;
  readonly rotated: true;
}> {
  const response = await input.rotateGroup(input.groupId);
  let cursor = response.readModel?.nextCursor;
  // For non-active organizations reconcileAfterOwnMutation is a no-op returning
  // undefined; the server state is committed and the org's local read model
  // catches up on its next open/reconcile.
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

function classifyRotationAttemptError(input: {
  readonly attempt: number;
  readonly error: unknown;
  readonly groupId: string;
  readonly logError: (message: string | Error, cause?: unknown) => void;
  readonly stillCurrent: () => boolean;
}): "retry" | "aborted" | "failed" {
  // Fail closed on verification errors during write/mutation so a compromised
  // policy mutation aborts the pass instead of continuing with further writes.
  if (input.error instanceof KeyingVerificationError) throw input.error;
  if (!input.stillCurrent()) return "aborted";
  if (
    isRetryableRotationConflict(input.error) &&
    input.attempt < MAX_ROTATE_ATTEMPTS - 1
  ) {
    return "retry";
  }
  input.logError(
    `Automatic shared-group rotation failed for group ${input.groupId}`,
    input.error,
  );
  return "failed";
}

async function runSingleRotateAttempt(
  input: GroupRotationIO & {
    readonly attempt: number;
    readonly groupId: string;
    readonly memberEpochs: ReadonlyMap<string, number>;
  },
): Promise<{
  readonly cursor?: string | undefined;
  readonly outcome:
    | "rotated"
    | "already_current"
    | "aborted"
    | "failed"
    | "retry";
}> {
  if (input.attempt > 0) {
    const recheck = await recheckGroupStaleness(input);
    if (recheck === "aborted" || recheck === "already_current") {
      return { outcome: recheck };
    }
    if (recheck === "retry") {
      return {
        outcome: input.attempt < MAX_ROTATE_ATTEMPTS - 1 ? "retry" : "failed",
      };
    }
  }
  const result = await attemptRotateOneGroup(input);
  return { cursor: result.cursor, outcome: "rotated" };
}

async function rotateOneStaleGroupWithRetry(
  input: GroupRotationIO & {
    readonly groupId: string;
    readonly memberEpochs: ReadonlyMap<string, number>;
  },
): Promise<{
  readonly cursor?: string | undefined;
  readonly outcome: "rotated" | "already_current" | "aborted" | "failed";
}> {
  for (let attempt = 0; attempt < MAX_ROTATE_ATTEMPTS; attempt += 1) {
    if (!input.stillCurrent()) return { outcome: "aborted" };
    try {
      const result = await runSingleRotateAttempt({ ...input, attempt });
      if (result.outcome !== "retry")
        return { ...result, outcome: result.outcome };
    } catch (error) {
      const action = classifyRotationAttemptError({
        attempt,
        error,
        groupId: input.groupId,
        logError: input.logError,
        stillCurrent: input.stillCurrent,
      });
      if (action !== "retry") return { outcome: action };
    }
  }
  return { outcome: "failed" };
}

async function rotateStaleGroupsPass(
  input: GroupRotationIO & {
    readonly resolveMemberEpochs: (
      userIds: readonly string[],
    ) => Promise<Map<string, number>>;
  },
): Promise<SharedOrganizationRotationOutcome> {
  const scan = await input.readGroups();
  if (!input.stillCurrent() || scan.status === "superseded") {
    return { status: "aborted" };
  }
  if (scan.status === "not_admin") {
    return { reason: "not_organization_admin", status: "skipped" };
  }
  if (scan.status === "unavailable") {
    return { reason: "policy_resolver_unavailable", status: "skipped" };
  }
  const uniqueMemberIds = [
    ...new Set(
      scan.groups.flatMap((group) =>
        group.envelopes.map((envelope) => envelope.userId),
      ),
    ),
  ];
  const memberEpochs = await input.resolveMemberEpochs(uniqueMemberIds);
  if (!input.stillCurrent()) return { status: "aborted" };
  const staleGroupIds = selectStaleGroupsForScan(scan, memberEpochs);
  if (staleGroupIds.length === 0) {
    return scan.unreadableGroupIds.length > 0
      ? { failedGroupIds: scan.unreadableGroupIds, status: "failed" }
      : { status: "up_to_date" };
  }
  return rotateOrderedGroups({
    ...input,
    initialFailedGroupIds: scan.unreadableGroupIds,
    memberEpochs,
    staleGroupIds,
  });
}

function finalizeOrderedRotationOutcome(
  rotatedGroupIds: readonly string[],
  failedGroupIds: readonly string[],
  lastReadModelCursor: string | undefined,
): SharedOrganizationRotationOutcome {
  if (rotatedGroupIds.length > 0) {
    return {
      ...(failedGroupIds.length > 0 ? { failedGroupIds } : {}),
      lastReadModelCursor,
      rotatedGroupIds,
      status: "rotated",
    };
  }
  return failedGroupIds.length > 0
    ? { failedGroupIds, status: "failed" }
    : { status: "up_to_date" };
}

async function rotateOrderedGroups(
  input: GroupRotationIO & {
    readonly initialFailedGroupIds: readonly string[];
    readonly memberEpochs: ReadonlyMap<string, number>;
    readonly staleGroupIds: readonly string[];
  },
): Promise<SharedOrganizationRotationOutcome> {
  const rotatedGroupIds: string[] = [];
  const failedGroupIds: string[] = [...input.initialFailedGroupIds];
  let lastReadModelCursor: string | undefined;
  for (const groupId of input.staleGroupIds) {
    if (!input.stillCurrent()) return { status: "aborted" };
    const result = await rotateOneStaleGroupWithRetry({ ...input, groupId });
    if (result.outcome === "aborted") return { status: "aborted" };
    if (result.outcome === "rotated") {
      rotatedGroupIds.push(groupId);
      if (result.cursor) lastReadModelCursor = result.cursor;
    } else if (result.outcome === "failed") {
      failedGroupIds.push(groupId);
    }
  }
  return finalizeOrderedRotationOutcome(
    rotatedGroupIds,
    failedGroupIds,
    lastReadModelCursor,
  );
}

/**
 * Inspects a shared organization's active groups read-only as an online admin and
 * automatically rotates any group whose member envelopes lag behind a member's
 * verified device-chain `userKeyEpoch` (#3580 Option 4B).
 */
export async function rotateStaleSharedOrganizationGroups(input: {
  readonly hooks?: SharedRotationHooks | undefined;
  readonly organizationId: string;
  readonly readModelCoordinator?: OrganizationReadModelCoordinator | undefined;
  readonly runtime: InternalRuntime;
  readonly stillCurrent: () => boolean;
}): Promise<SharedOrganizationRotationOutcome> {
  const prepared = prepareSharedRotationContext(input);
  if (!prepared.ok) {
    return { reason: prepared.failure, status: "skipped" };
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
    slot = { state: INITIAL_SHARED_GROUP_EPOCH_ROTATION_STATE };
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

async function executeScheduledPass(input: {
  readonly activeCursor: string | null;
  readonly hooks?: SharedRotationHooks | undefined;
  readonly logError: (message: string | Error, cause?: unknown) => void;
  readonly now: () => number;
  readonly organizationId: string;
  readonly readModelCoordinator?: OrganizationReadModelCoordinator | undefined;
  readonly runtime: InternalRuntime;
  readonly stillCurrent: () => boolean;
}): Promise<CompletedPassSummary | undefined> {
  try {
    const outcome = await rotateStaleSharedOrganizationGroups({
      hooks: input.hooks,
      organizationId: input.organizationId,
      readModelCoordinator: input.readModelCoordinator,
      runtime: input.runtime,
      stillCurrent: input.stillCurrent,
    });
    if (outcome.status === "aborted" || outcome.status === "skipped") {
      return undefined;
    }
    // Record completion on rotated, up_to_date, and failed passes alike so a
    // persistently failing group backs off for SCAN_COOLDOWN_MS.
    return {
      at: input.now(),
      cursor:
        outcome.status === "rotated" && outcome.lastReadModelCursor
          ? outcome.lastReadModelCursor
          : input.activeCursor,
    };
  } catch (error) {
    input.logError("Automatic shared-group epoch rotation failed", error);
    return { at: input.now(), cursor: input.activeCursor };
  }
}

async function runScheduledRotationLoop(input: {
  readonly fallbackCursor: string | null;
  readonly hooks?: SharedRotationHooks | undefined;
  readonly initialRun: symbol;
  readonly logError: (message: string | Error, cause?: unknown) => void;
  readonly now: () => number;
  readonly organizationId: string;
  readonly readModelCoordinator?: OrganizationReadModelCoordinator | undefined;
  readonly runtime: InternalRuntime;
  readonly slot: OrgRotationSlot;
  readonly stillCurrent: () => boolean;
}): Promise<void> {
  let activeRun = input.initialRun;
  // Yield one microtask so the synchronous `start` dispatch immediately after
  // launching this loop enters `running` before the first state read.
  await Promise.resolve();
  try {
    while (input.stillCurrent()) {
      const activeCursor =
        input.slot.state.status === "running"
          ? input.slot.state.activeCursor
          : input.fallbackCursor;
      const completed = await executeScheduledPass({
        activeCursor,
        hooks: input.hooks,
        logError: input.logError,
        now: input.now,
        organizationId: input.organizationId,
        readModelCoordinator: input.readModelCoordinator,
        runtime: input.runtime,
        stillCurrent: input.stillCurrent,
      });
      const nextRun = input.stillCurrent()
        ? Symbol("shared-group-epoch-rotation-rescan")
        : undefined;
      const nextState = dispatchSlot(input.slot, {
        completed,
        nextRun,
        run: activeRun,
        type: "finish",
      });
      if (nextState.status !== "running" || nextState.run !== nextRun) break;
      activeRun = nextRun;
    }
  } finally {
    dispatchSlot(input.slot, { run: activeRun, type: "reset" });
  }
}

/**
 * Schedules non-blocking automatic stale-epoch rotation for one shared
 * organization, serialized per `(DomainScope, organizationId)` with an explicit
 * state machine owning the active worker promise, coalesced cursor, and
 * completion cooldown record.
 */
export function scheduleSharedOrganizationEpochRotation(input: {
  readonly hooks?: SharedRotationHooks | undefined;
  readonly organizationId: string;
  readonly readModelCoordinator?: OrganizationReadModelCoordinator | undefined;
  readonly readModelCursor?: string | null | undefined;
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
  const cursor = input.readModelCursor ?? null;
  const slot = slotFor(domainScope, input.organizationId);
  if (slot.state.status === "running") {
    dispatchSlot(slot, { cursor, type: "coalesce" });
    return slot.state.work;
  }
  if (shouldSkipCooldownScan(slot.state.lastCompleted, cursor, now())) {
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
  const work = runScheduledRotationLoop({
    fallbackCursor: cursor,
    hooks: input.hooks,
    initialRun,
    logError: snapshot.util.logError,
    now,
    organizationId: input.organizationId,
    readModelCoordinator: input.readModelCoordinator,
    runtime: input.runtime,
    slot,
    stillCurrent,
  });
  dispatchSlot(slot, { cursor, run: initialRun, type: "start", work });
  return work;
}
