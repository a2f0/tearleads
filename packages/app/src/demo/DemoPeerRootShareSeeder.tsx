import { useEffect, useMemo, useRef } from "react";
import { useIdentityEngineClient } from "../providers/engine/useIdentityEngineClient";
import { useLog } from "../providers/logging/LogProvider";
import {
  useTearleads,
  useTearleadsRuntime,
} from "../providers/sdk/TearleadsProvider";
import { useTearleadsExternalStoreSnapshot } from "../providers/sdk/useTearleadsSubscription";
import { usePaneSide } from "../shell/pane/dual-pane";
import { useDeviceFirstContainerContents } from "../stores/device-first/DeviceFirstProvider";
import {
  attemptPeerRootShareSeed,
  hasReadyPersonalRootContainer,
  type PeerRootShareSeedActions,
  shouldAttemptRootShareSeed,
} from "./demoPeerRootShareSeed";

export interface DemoPeerSettledScope {
  readonly organizationId: string;
  readonly peerUserId: string;
}

const ROOT_SHARE_SEED_MAX_ATTEMPTS = 10;
const ROOT_SHARE_SEED_RETRY_MS = 2000;

interface PersonalRootShareTarget {
  readonly peerUserId: string;
  readonly rootContainerId: string;
  readonly scopeKey: string;
}

function canWritePersonalRootShare(
  runtime: ReturnType<typeof useTearleadsRuntime>,
): boolean {
  return Boolean(
    runtime.infra.dbStatus === "ready" &&
      runtime.state.online &&
      runtime.auth.organizationId &&
      runtime.auth.userId &&
      runtime.crypto.signingFingerprint &&
      runtime.crypto.signingKeyPair &&
      runtime.crypto.encapsulationKeyPair,
  );
}

function resolvePersonalRootShareTarget(input: {
  readonly peerUserId: string | null;
  readonly rootReady: boolean;
  readonly rosterSettledScope: DemoPeerSettledScope | null;
  readonly runtime: ReturnType<typeof useTearleadsRuntime>;
  readonly side: ReturnType<typeof usePaneSide>;
}): PersonalRootShareTarget | null {
  const { peerUserId, rootReady, rosterSettledScope, runtime, side } = input;
  const organizationId = runtime.auth.organizationId;
  const rootContainerId =
    runtime.auth.rootContainerId ?? runtime.state.containerId;
  const isPersonalOrganization = Boolean(
    organizationId && organizationId === runtime.auth.defaultOrganizationId,
  );
  const rosterSettled = Boolean(
    organizationId &&
      peerUserId &&
      rosterSettledScope?.organizationId === organizationId &&
      rosterSettledScope.peerUserId === peerUserId,
  );
  const allowed = shouldAttemptRootShareSeed({
    canWrite: canWritePersonalRootShare(runtime),
    isAuthenticated: runtime.auth.isAuthenticated,
    isPersonalOrganization,
    peerUserId,
    rootContainerId,
    rootReady,
    rosterSettled,
    side,
  });
  if (!allowed || !organizationId || !rootContainerId || !peerUserId) {
    return null;
  }
  return {
    peerUserId,
    rootContainerId,
    scopeKey: `${organizationId}:${rootContainerId}:${peerUserId}`,
  };
}

function usePersonalRootShareSeedLoop(input: {
  readonly actions: PeerRootShareSeedActions;
  readonly enabled: boolean;
  readonly log: (message: string) => void;
  readonly logError: (message: string, error?: unknown) => void;
  readonly target: PersonalRootShareTarget | null;
}): void {
  const { actions, enabled, log, logError, target } = input;
  const settledScopeRef = useRef<string | null>(null);
  const peerUserId = target?.peerUserId ?? null;
  const rootContainerId = target?.rootContainerId ?? null;
  const scopeKey = target?.scopeKey ?? null;

  useEffect(() => {
    if (!enabled || !peerUserId || !rootContainerId || !scopeKey) {
      return;
    }
    const targetPeerUserId = peerUserId;
    const targetRootContainerId = rootContainerId;
    const targetScopeKey = scopeKey;
    if (settledScopeRef.current === targetScopeKey) {
      return;
    }

    let active = true;
    let retryTimer: ReturnType<typeof setTimeout> | undefined;
    let attempts = 0;

    const stopAfterIdentityIntegrityFailure = (error: unknown): void => {
      active = false;
      logError(
        "Demo peer bootstrap: stopped root share seeding after an identity integrity failure.",
        error,
      );
    };
    const startAttempt = (): void => {
      void attempt().catch(stopAfterIdentityIntegrityFailure);
    };
    const retryOrGiveUp = (spendsAttempt: boolean): void => {
      if (spendsAttempt) attempts += 1;
      if (attempts < ROOT_SHARE_SEED_MAX_ATTEMPTS) {
        retryTimer = setTimeout(startAttempt, ROOT_SHARE_SEED_RETRY_MS);
      } else {
        logError(
          `Demo peer bootstrap: gave up sharing Peer 1 root with Peer 2 after ${ROOT_SHARE_SEED_MAX_ATTEMPTS} attempts.`,
        );
      }
    };
    async function attempt(): Promise<void> {
      if (!active || settledScopeRef.current === targetScopeKey) {
        return;
      }

      const outcome = await attemptPeerRootShareSeed(
        actions,
        targetRootContainerId,
        targetPeerUserId,
        { log, logError },
        () => active,
      );
      if (!active) {
        return;
      }
      if (outcome === "settled") {
        settledScopeRef.current = targetScopeKey;
        return;
      }
      // Another tab's transaction is not this seed's failure (#3360).
      retryOrGiveUp(outcome !== "busy");
    }

    startAttempt();
    return () => {
      active = false;
      if (retryTimer) {
        clearTimeout(retryTimer);
      }
    };
  }, [actions, enabled, log, logError, peerUserId, rootContainerId, scopeKey]);
}

async function loadEngineContainerGrantsInfo(input: {
  readonly containerId: string;
  readonly engineClient: NonNullable<
    ReturnType<typeof useIdentityEngineClient>
  >;
  readonly organizationId: string | null;
  readonly userId: string | null;
}): Promise<{
  readonly remoteInfo: {
    readonly grants: ReadonlyArray<{
      readonly subjectId: string;
      readonly subjectType: "group" | "user";
    }>;
  };
} | null> {
  if (!input.organizationId) return null;
  const res = await input.engineClient.dispatch({
    method: "getOrgReadModel",
    organizationId: input.organizationId,
    ...(input.userId ? { requesterUserId: input.userId } : {}),
  });
  if (res.kind !== "orgReadModel") return null;
  const grants: Array<{
    readonly subjectId: string;
    readonly subjectType: "group" | "user";
  }> = [];
  for (const grant of res.readModel.grants) {
    if (
      grant.containerId === input.containerId &&
      (grant.subjectType === "user" || grant.subjectType === "group")
    ) {
      grants.push({
        subjectId: grant.subjectId,
        subjectType: grant.subjectType,
      });
    }
  }
  return { remoteInfo: { grants } };
}

/**
 * Headless seeder: on Peer 1 (`side === "left"`), once Peer 2 is settled on
 * Peer 1's personal organization roster and Peer 1's root container has
 * hydrated, grants Peer 2 read-only access to Peer 1's root container.
 * Idempotent across reloads and never downgrades an existing direct grant.
 */
export function DemoPeerRootShareSeeder({
  enabled,
  peerUserId,
  rosterSettledScope,
}: {
  readonly enabled: boolean;
  readonly peerUserId: string | null;
  readonly rosterSettledScope: DemoPeerSettledScope | null;
}): null {
  const side = usePaneSide();
  const tearleads = useTearleads();
  const runtime = useTearleadsRuntime();
  const engineClient = useIdentityEngineClient();
  const { containerStore } = useDeviceFirstContainerContents();
  const containerSnapshot = useTearleadsExternalStoreSnapshot(containerStore);
  const { log, logError } = useLog();

  const rootReady = hasReadyPersonalRootContainer({
    nodes: containerSnapshot.nodes,
    organizationId: runtime.auth.organizationId,
    ready: containerSnapshot.ready,
    rootContainerId: runtime.auth.rootContainerId ?? runtime.state.containerId,
  });
  const target = resolvePersonalRootShareTarget({
    peerUserId,
    rootReady,
    rosterSettledScope,
    runtime,
    side,
  });
  const actions = useMemo<PeerRootShareSeedActions>(
    () => ({
      loadContainerInfo: (containerId) => {
        const containerOrgId =
          containerStore
            .getSnapshot()
            .nodes.find((node) => node.id === containerId)?.organizationId ??
          runtime.auth.organizationId;
        return engineClient
          ? loadEngineContainerGrantsInfo({
              containerId,
              engineClient,
              organizationId: containerOrgId,
              userId: runtime.auth.userId,
            })
          : tearleads.containerContents.loadContainerInfo({
              containerId,
              remoteInfoMode: "always",
            });
      },
      shareWithUser: (containerId, userId, accessLevel) =>
        containerStore.shareWithUser(containerId, userId, accessLevel),
    }),
    [
      containerStore,
      engineClient,
      runtime.auth.organizationId,
      runtime.auth.userId,
      tearleads,
    ],
  );

  usePersonalRootShareSeedLoop({
    actions,
    enabled,
    log,
    logError,
    target,
  });

  return null;
}
