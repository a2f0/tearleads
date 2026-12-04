import { KeyingVerificationError } from "@tearleads/crypto";
import { organizationAdminSignerUserIds } from "../../data/principalContracts/principalPolicyAdminSigners";
import { ProjectionDependencyUnavailableError } from "../../data/shared/dependencyUnavailable";
import type { DomainScope } from "../../data/shared/domainScope";
import { runWithSecurityIncidentReporting } from "../../data/shared/securityIncidents";
import {
  resolveCurrentUserEncryptionTarget,
  type TrustedUserIdentityResolver,
} from "../../data/trustedUserIdentity";
import { createRuntimeCurrentOrganizationMutation } from "../../workflows/organizations/principalMutations/runtimeCurrentOrganizationMutation";
import type {
  InternalRuntime,
  InternalWorkflowRuntimeInput,
} from "../runtime/workflowRuntime";
import { createCurrentPrincipalMutation } from "./currentPrincipalMutations";
import { resolveRotationSigningContext } from "./deviceRemovalRotation";
import type { OrganizationReadModelCoordinator } from "./organizationReadModelCoordinator";
import {
  type GroupEnvelopeSnapshot,
  groupHasStaleMemberEnvelope,
  INITIAL_SHARED_GROUP_EPOCH_ROTATION_STATE,
  orderStaleGroupIds,
  type SharedGroupEpochRotationEvent,
  type SharedGroupEpochRotationState,
  transitionSharedGroupEpochRotation,
} from "./sharedGroupEpochRotationState";

const MAX_MEMBER_CHAIN_CONCURRENCY = 4;
const MAX_ROTATE_ATTEMPTS = 3;

export type SharedOrganizationRotationOutcome =
  | { readonly rotatedGroupIds: readonly string[]; readonly status: "rotated" }
  | { readonly status: "up_to_date" }
  | { readonly reason: string; readonly status: "skipped" };

interface OrganizationEnvelopeScan {
  readonly adminGroupId: string;
  readonly groups: readonly GroupEnvelopeSnapshot[];
  readonly memberGroupId: string;
}

type OrgMutator = NonNullable<
  ReturnType<typeof createRuntimeCurrentOrganizationMutation>
>;
type GroupMutator = NonNullable<
  ReturnType<typeof createCurrentPrincipalMutation>
>;

async function resolveSingleMemberEpoch(input: {
  readonly logError: (message: string | Error, cause?: unknown) => void;
  readonly resolveTrustedUserIdentity: TrustedUserIdentityResolver;
  readonly stillCurrent: () => boolean;
  readonly userId: string;
}): Promise<number | null> {
  try {
    const identity = await input.resolveTrustedUserIdentity(input.userId);
    if (!identity || !input.stillCurrent()) return null;
    const target = await resolveCurrentUserEncryptionTarget({
      identity,
      refresh: true,
      userDeviceChain: input.resolveTrustedUserIdentity.userDeviceChain,
    });
    return target.userKeyEpoch;
  } catch (error) {
    if (error instanceof KeyingVerificationError) throw error;
    input.logError(
      `Failed to inspect user key epoch for shared-group rotation (${input.userId})`,
      error,
    );
    return null;
  }
}

async function resolveMemberCurrentKeyEpochs(input: {
  readonly logError: (message: string | Error, cause?: unknown) => void;
  readonly resolveTrustedUserIdentity: TrustedUserIdentityResolver;
  readonly stillCurrent: () => boolean;
  readonly userIds: readonly string[];
}): Promise<Map<string, number>> {
  const epochs = new Map<string, number>();
  if (
    !input.resolveTrustedUserIdentity.userDeviceChain ||
    input.userIds.length === 0
  ) {
    return epochs;
  }
  let cursor = 0;
  const runWorker = async () => {
    while (cursor < input.userIds.length && input.stillCurrent()) {
      const userId = input.userIds[cursor];
      cursor += 1;
      if (!userId) continue;
      const epoch = await resolveSingleMemberEpoch({ ...input, userId });
      if (epoch !== null) epochs.set(userId, epoch);
    }
  };
  const workers = Math.min(MAX_MEMBER_CHAIN_CONCURRENCY, input.userIds.length);
  await Promise.all(Array.from({ length: workers }, () => runWorker()));
  return epochs;
}

async function readOrganizationGroupEnvelopes(input: {
  readonly groupIds?: readonly string[] | undefined;
  readonly mutateOrg: OrgMutator;
  readonly organizationId: string;
  readonly signerUserId: string;
  readonly stillCurrent: () => boolean;
}): Promise<OrganizationEnvelopeScan | null> {
  try {
    return await input.mutateOrg(
      {
        organizationId: input.organizationId,
        signerUserId: input.signerUserId,
        stillCurrent: input.stillCurrent,
      },
      async (context) => {
        if (
          !organizationAdminSignerUserIds(context.admins.policy).includes(
            input.signerUserId,
          )
        ) {
          return null;
        }
        const allIds = context.descriptor.groupHeads.map(
          (head) => head.principalId,
        );
        const targetIds = input.groupIds
          ? input.groupIds.filter((id) => allIds.includes(id))
          : allIds;
        const groups: GroupEnvelopeSnapshot[] = [];
        for (const groupId of targetIds) {
          if (!context.stillCurrent()) break;
          const resolved =
            groupId === context.descriptor.adminGroupId
              ? context.admins
              : await context.readGroup(groupId);
          groups.push({
            envelopes: resolved.current.currentMemberEnvelopes.envelopes,
            groupId,
          });
        }
        return {
          adminGroupId: context.descriptor.adminGroupId,
          groups,
          memberGroupId: context.descriptor.memberGroupId,
        };
      },
    );
  } catch (error) {
    if (
      error instanceof Error &&
      error.message === "Organization admin authority is required"
    ) {
      return null;
    }
    throw error;
  }
}

function isRetryableRotationConflict(error: unknown): boolean {
  return (
    error instanceof ProjectionDependencyUnavailableError ||
    (error instanceof Error && error.message === "Group policy update failed")
  );
}

async function isGroupStillStale(input: {
  readonly groupId: string;
  readonly memberEpochs: ReadonlyMap<string, number>;
  readonly mutateOrg: OrgMutator;
  readonly organizationId: string;
  readonly signerUserId: string;
  readonly stillCurrent: () => boolean;
}): Promise<boolean> {
  const fresh = await readOrganizationGroupEnvelopes({
    groupIds: [input.groupId],
    mutateOrg: input.mutateOrg,
    organizationId: input.organizationId,
    signerUserId: input.signerUserId,
    stillCurrent: input.stillCurrent,
  });
  const currentGroup = fresh?.groups[0];
  return Boolean(
    currentGroup &&
      groupHasStaleMemberEnvelope(currentGroup, input.memberEpochs),
  );
}

async function attemptRotateOneGroup(input: {
  readonly groupId: string;
  readonly logError: (message: string | Error, cause?: unknown) => void;
  readonly mutateCurrent: GroupMutator;
  readonly organizationId: string;
  readonly readModelCoordinator?: OrganizationReadModelCoordinator | undefined;
  readonly stillCurrent: () => boolean;
}): Promise<boolean> {
  const { response } = await input.mutateCurrent(input.groupId, {
    kind: "rotate",
  });
  if (input.readModelCoordinator && input.stillCurrent()) {
    await input.readModelCoordinator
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
      });
  }
  return true;
}

async function rotateOneStaleGroupWithRetry(input: {
  readonly groupId: string;
  readonly logError: (message: string | Error, cause?: unknown) => void;
  readonly memberEpochs: ReadonlyMap<string, number>;
  readonly mutateCurrent: GroupMutator;
  readonly mutateOrg: OrgMutator;
  readonly organizationId: string;
  readonly readModelCoordinator?: OrganizationReadModelCoordinator | undefined;
  readonly signerUserId: string;
  readonly stillCurrent: () => boolean;
}): Promise<boolean> {
  for (let attempt = 0; attempt < MAX_ROTATE_ATTEMPTS; attempt += 1) {
    if (!input.stillCurrent()) return false;
    if (attempt > 0 && !(await isGroupStillStale(input))) return false;
    try {
      return await attemptRotateOneGroup(input);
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
        return false;
      }
    }
  }
  return false;
}

function prepareSharedRotationContext(input: {
  readonly organizationId: string;
  readonly runtime: InternalRuntime;
  readonly stillCurrent: () => boolean;
}) {
  const baseSnapshot = input.runtime.workflowInput();
  const signerUserId = baseSnapshot.auth.userId;
  const signingContext = resolveRotationSigningContext(baseSnapshot.crypto);
  if (
    !input.organizationId ||
    !baseSnapshot.auth.isAuthenticated ||
    !baseSnapshot.state.online ||
    !signerUserId ||
    !baseSnapshot.auth.defaultOrganizationId ||
    input.organizationId === baseSnapshot.auth.defaultOrganizationId ||
    !signingContext ||
    !input.runtime.identityTrustDomain ||
    baseSnapshot.infra.dbStatus !== "ready" ||
    !baseSnapshot.resolveTrustedUserIdentity?.userDeviceChain ||
    !input.stillCurrent()
  ) {
    return null;
  }
  const runtime: InternalWorkflowRuntimeInput =
    baseSnapshot.auth.organizationId === input.organizationId
      ? baseSnapshot
      : {
          ...baseSnapshot,
          auth: { ...baseSnapshot.auth, organizationId: input.organizationId },
        };
  const mutateOrg = createRuntimeCurrentOrganizationMutation(runtime);
  const mutateCurrent = createCurrentPrincipalMutation({
    organizationId: input.organizationId,
    runtime,
    signerUserId,
    ...signingContext,
    stillCurrent: input.stillCurrent,
  });
  return mutateOrg && mutateCurrent
    ? { mutateCurrent, mutateOrg, runtime, signerUserId }
    : null;
}

/**
 * Inspects a shared organization's active groups as an online admin and
 * automatically rotates any group whose member envelopes lag behind a member's
 * verified device-chain `userKeyEpoch` (#3580 Option 4B).
 */
export async function rotateStaleSharedOrganizationGroups(input: {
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
  const { mutateCurrent, mutateOrg, runtime, signerUserId } = prepared;
  return runWithSecurityIncidentReporting(
    runtime.util.reportSecurityIncident,
    {
      objectId: input.organizationId,
      objectKind: "principal",
      operation: "organization.shared_group_epoch_rotation",
      organizationId: input.organizationId,
    },
    async () => {
      const scan = await readOrganizationGroupEnvelopes({
        mutateOrg,
        organizationId: input.organizationId,
        signerUserId,
        stillCurrent: input.stillCurrent,
      });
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
      const memberEpochs = await resolveMemberCurrentKeyEpochs({
        logError: runtime.util.logError,
        resolveTrustedUserIdentity: runtime.resolveTrustedUserIdentity,
        stillCurrent: input.stillCurrent,
        userIds: uniqueMemberIds,
      });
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
      for (const groupId of staleGroupIds) {
        if (!input.stillCurrent()) break;
        const rotated = await rotateOneStaleGroupWithRetry({
          groupId,
          logError: runtime.util.logError,
          memberEpochs,
          mutateCurrent,
          mutateOrg,
          organizationId: input.organizationId,
          readModelCoordinator: input.readModelCoordinator,
          signerUserId,
          stillCurrent: input.stillCurrent,
        });
        if (rotated) {
          rotatedGroupIds.push(groupId);
          input.onGroupRotated?.(groupId);
        }
      }
      return rotatedGroupIds.length > 0
        ? { rotatedGroupIds, status: "rotated" }
        : { status: "up_to_date" };
    },
  );
}

interface OrgRotationSlot {
  inFlight: Promise<void> | null;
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
    slot = { inFlight: null, state: INITIAL_SHARED_GROUP_EPOCH_ROTATION_STATE };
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

/**
 * Schedules non-blocking automatic stale-epoch rotation for one shared
 * organization, serialized per `(DomainScope, organizationId)` and coalescing
 * overlapping triggers through `transitionSharedGroupEpochRotation`.
 */
export function scheduleSharedOrganizationEpochRotation(input: {
  readonly organizationId: string;
  readonly readModelCoordinator?: OrganizationReadModelCoordinator | undefined;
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
  const slot = slotFor(domainScope, input.organizationId);
  const run = Symbol("shared-group-epoch-rotation");
  const wasIdle = slot.state.status === "idle";
  dispatchSlot(slot, { run, type: "request" });
  if (!wasIdle && slot.inFlight) return slot.inFlight;
  const stillCurrent = () => {
    const live = input.runtime.workflowInput();
    return (
      input.runtime.sessionGeneration === sessionGeneration &&
      live.state.domainScope === domainScope &&
      live.auth.isAuthenticated &&
      live.state.online
    );
  };
  let work: Promise<void> | null = null;
  work = (async () => {
    try {
      let activeRun = run;
      while (stillCurrent()) {
        await rotateStaleSharedOrganizationGroups({
          onGroupRotated: (groupId) =>
            dispatchSlot(slot, {
              groupId,
              run: activeRun,
              type: "group_rotated",
            }),
          onScanComplete: (groupIds) =>
            dispatchSlot(slot, {
              groupIds,
              run: activeRun,
              type: "scan_complete",
            }),
          organizationId: input.organizationId,
          readModelCoordinator: input.readModelCoordinator,
          runtime: input.runtime,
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
        if (nextState.status !== "scanning" || !nextRun) break;
        activeRun = nextRun;
      }
    } catch (error) {
      snapshot.util.logError(
        "Automatic shared-group epoch rotation failed",
        error,
      );
    } finally {
      dispatchSlot(slot, { type: "reset" });
      if (slot.inFlight === work) slot.inFlight = null;
    }
  })();
  slot.inFlight = work;
  return work;
}
