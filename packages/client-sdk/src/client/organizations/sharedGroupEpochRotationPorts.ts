import type { DomainScope } from "../../data/shared/domainScope";
import {
  loadLocalOrganizationDirectoryAndGroups,
  type OrganizationMembership,
} from "../../workflows/organizations";
import type {
  InternalRuntime,
  InternalWorkflowRuntimeInput,
} from "../runtime/workflowRuntime";
import type { OrganizationReadModelCoordinator } from "./organizationReadModelCoordinator";
import { rotateStaleSharedOrganizationGroups } from "./sharedGroupEpochRotation";
import type { SharedRotationHooks } from "./sharedGroupEpochRotationScan";
import {
  type CompletedPassSummary,
  INITIAL_SHARED_GROUP_EPOCH_ROTATION_STATE,
  type SharedGroupEpochRotationEvent,
  type SharedGroupEpochRotationState,
  shouldSkipCooldownScan,
  transitionSharedGroupEpochRotation,
} from "./sharedGroupEpochRotationState";

// Cap coalesced rescans per scheduled work promise so a persistently stale
// group whose own fallback reconcile re-triggers feed hints cannot spin.
const MAX_PASSES_PER_WORK = 3;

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
  let passes = 0;
  // Yield one microtask so the synchronous `start` dispatch immediately after
  // launching this loop enters `running` before the first state read.
  await Promise.resolve();
  try {
    while (input.stillCurrent() && passes < MAX_PASSES_PER_WORK) {
      passes += 1;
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
      const nextRun =
        input.stillCurrent() && passes < MAX_PASSES_PER_WORK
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
 * state machine owning the active worker promise, coalesced trigger, and
 * per-trigger cooldown record.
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

function mayHaveStaleSharedOrgEnvelopes(
  hasOtherMembers: boolean,
  snapshot: InternalWorkflowRuntimeInput,
): boolean {
  // Every member envelope starts at userKeyEpoch >= 1, so a solo organization
  // whose sole user is still at epoch 1 cannot hold a stale envelope; skipping
  // avoids extra policy and device-chain fetches during new-org activation.
  return (
    hasOtherMembers ||
    (snapshot.crypto.userEncryptionSecretKeys?.length ?? 0) > 1
  );
}

/**
 * Schedules automatic shared-group epoch rotation after membership refresh for
 * every non-personal, non-paused organization whose local directory records the
 * signed-in user as an active admin — without requiring that org to be active.
 */
function scheduleSharedAdminOrgRotationsForMemberships(input: {
  readonly loadLocalDirectory: typeof loadLocalOrganizationDirectoryAndGroups;
  readonly memberships: readonly OrganizationMembership[];
  readonly readModelCoordinator?: OrganizationReadModelCoordinator | undefined;
  readonly runtime: InternalRuntime;
  readonly scheduleRotation: typeof scheduleSharedOrganizationEpochRotation;
}): void {
  const snapshot = input.runtime.workflowInput();
  const { userId } = snapshot.auth;
  const { domainScope } = snapshot.state;
  const sessionGeneration = input.runtime.sessionGeneration;
  if (
    !userId ||
    !snapshot.auth.isAuthenticated ||
    !snapshot.state.online ||
    snapshot.infra.dbStatus !== "ready"
  ) {
    return;
  }
  const execSql = snapshot.infra.execSql;
  for (const membership of input.memberships) {
    if (membership.isPersonalOrganizationOwner || membership.syncPaused) {
      continue;
    }
    void input
      .loadLocalDirectory({
        currentUserId: userId,
        execSql,
        organizationId: membership.organizationId,
      })
      .then((local) => {
        const live = input.runtime.workflowInput();
        const hasOtherMembers =
          local?.directory.users.some((user) => !user.isSelf) ?? false;
        if (
          input.runtime.sessionGeneration !== sessionGeneration ||
          live.state.domainScope !== domainScope ||
          !local?.directory.currentUser.isOrgAdmin ||
          !mayHaveStaleSharedOrgEnvelopes(hasOtherMembers, live)
        ) {
          return;
        }
        return input.scheduleRotation({
          organizationId: membership.organizationId,
          readModelCoordinator: input.readModelCoordinator,
          runtime: input.runtime,
        });
      })
      .catch((error: unknown) => {
        snapshot.util.logError(
          `Failed to inspect local directory for shared-group rotation (${membership.organizationId})`,
          error,
        );
      });
  }
}

export function createSharedOrgRotationPorts(
  runtime: InternalRuntime,
  getReadModelCoordinator: () => OrganizationReadModelCoordinator,
  options?: {
    readonly loadLocalDirectory?:
      | typeof loadLocalOrganizationDirectoryAndGroups
      | undefined;
    readonly scheduleRotation?:
      | typeof scheduleSharedOrganizationEpochRotation
      | undefined;
  },
) {
  const loadLocalDirectory =
    options?.loadLocalDirectory ?? loadLocalOrganizationDirectoryAndGroups;
  const scheduleRotation =
    options?.scheduleRotation ?? scheduleSharedOrganizationEpochRotation;
  return {
    onAdminFeedReconciled: (input: {
      readonly hasOtherMembers: boolean;
      readonly organizationId: string;
      readonly readModelCursor: string;
    }) => {
      if (
        !mayHaveStaleSharedOrgEnvelopes(
          input.hasOtherMembers,
          runtime.workflowInput(),
        )
      ) {
        return Promise.resolve();
      }
      return scheduleRotation({
        organizationId: input.organizationId,
        readModelCoordinator: getReadModelCoordinator(),
        readModelCursor: input.readModelCursor,
        runtime,
      });
    },
    onMembershipsRefreshed: (memberships: readonly OrganizationMembership[]) =>
      scheduleSharedAdminOrgRotationsForMemberships({
        loadLocalDirectory,
        memberships,
        readModelCoordinator: getReadModelCoordinator(),
        runtime,
        scheduleRotation,
      }),
  };
}
