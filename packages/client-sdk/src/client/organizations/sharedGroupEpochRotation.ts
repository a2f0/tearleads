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
  selectStaleGroupsForScan,
} from "./sharedGroupEpochRotationScan";
import {
  type CompletedRotationRecord,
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
  | { readonly status: "aborted" }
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

function classifyRotationAttemptError(input: {
  readonly attempt: number;
  readonly error: unknown;
  readonly groupId: string;
  readonly logError: (message: string | Error, cause?: unknown) => void;
  readonly stillCurrent: () => boolean;
}): "retry" | "aborted" | "failed" {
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
  readonly outcome: "rotated" | "already_current" | "aborted" | "failed";
}> {
  for (let attempt = 0; attempt < MAX_ROTATE_ATTEMPTS; attempt += 1) {
    if (!input.stillCurrent()) return { outcome: "aborted" };
    try {
      if (attempt > 0 && !(await isGroupStillStale(input))) {
        return { outcome: "already_current" };
      }
      const result = await attemptRotateOneGroup(input);
      return { cursor: result.cursor, outcome: "rotated" };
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

async function rotateStaleGroupsPass(input: {
  readonly logError: (message: string | Error, cause?: unknown) => void;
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
  if (!input.stillCurrent()) return { status: "aborted" };
  if (!scan) return { reason: "not_organization_admin", status: "skipped" };
  const uniqueMemberIds = [
    ...new Set(
      scan.groups.flatMap((group) =>
        group.envelopes.map((envelope) => envelope.userId),
      ),
    ),
  ];
  const memberEpochs = await input.resolveMemberEpochs(uniqueMemberIds);
  if (!input.stillCurrent()) return { status: "aborted" };
  const staleGroupIds = selectStaleGroupsForScan(
    scan,
    memberEpochs,
    orderStaleGroupIds,
    groupHasStaleMemberEnvelope,
  );
  if (staleGroupIds.length === 0) return { status: "up_to_date" };
  return rotateOrderedGroups({ ...input, memberEpochs, staleGroupIds });
}

async function rotateOrderedGroups(input: {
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
  readonly staleGroupIds: readonly string[];
  readonly stillCurrent: () => boolean;
}): Promise<SharedOrganizationRotationOutcome> {
  const rotatedGroupIds: string[] = [];
  const failedGroupIds: string[] = [];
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

function shouldSkipCooldownScan(
  lastCompleted: CompletedRotationRecord | null,
  readModelCursor: string | null,
  nowMs: number,
): boolean {
  if (!lastCompleted) return false;
  if (nowMs - lastCompleted.at >= SCAN_COOLDOWN_MS) return false;
  // Skip repeated triggers with the same cursor (including repeated null-cursor
  // membership refreshes), while allowing a cursorless membership refresh after
  // a feed scan so reconnects still notice out-of-band peer epoch changes.
  return lastCompleted.cursor === readModelCursor;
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
}): Promise<CompletedRotationRecord | undefined> {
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
