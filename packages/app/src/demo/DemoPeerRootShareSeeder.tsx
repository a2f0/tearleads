import type { EngineClient } from "@tearleads/client-sdk";
import { runEngineReadFolderAccess } from "@tearleads/client-sdk/engine-workflows";
import { useMemo } from "react";
import { useIdentityEngineClient } from "../providers/engine/useIdentityEngineClient";
import { useLog } from "../providers/logging/LogProvider";
import { useTearleadsRuntime } from "../providers/sdk/TearleadsProvider";
import { useTearleadsExternalStoreSnapshot } from "../providers/sdk/useTearleadsSubscription";
import { usePaneSide } from "../shell/pane/dual-pane";
import { useDeviceFirstContainerContents } from "../stores/device-first/DeviceFirstProvider";
import {
  attemptPeerRootShareSeed,
  hasReadyPersonalRootContainer,
  type PeerRootShareSeedActions,
  type RootContainerGrant,
  shouldAttemptRootShareSeed,
} from "./demoPeerRootShareSeed";
import { type DemoSeed, useDemoSeedLoop } from "./demoPeerSeedLoop";
import { demoPersonalOrganization } from "./demoPersonalOrganization";

export interface DemoPeerSettledScope {
  readonly organizationId: string;
  readonly peerUserId: string;
}

const ROOT_SHARE_SEED_MESSAGES = {
  gaveUp: "Demo peer bootstrap: gave up sharing Peer 1 root with Peer 2",
  stopped:
    "Demo peer bootstrap: stopped root share seeding after an identity integrity failure.",
};

interface PersonalRootShareTarget {
  readonly peerUserId: string;
  readonly rootContainerId: string;
  readonly scopeKey: string;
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
  const rootContainerId = runtime.auth.rootContainerId ?? null;
  const personal = demoPersonalOrganization(runtime);
  const rosterSettled = Boolean(
    organizationId &&
      peerUserId &&
      rosterSettledScope?.organizationId === organizationId &&
      rosterSettledScope.peerUserId === peerUserId,
  );
  const allowed = shouldAttemptRootShareSeed({
    canWrite:
      runtime.infra.dbStatus === "ready" &&
      runtime.state.online &&
      personal.canWrite,
    isAuthenticated: runtime.auth.isAuthenticated,
    isPersonalOrganization: personal.isPersonalOrganization,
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

async function readDirectGrants(
  engineClient: EngineClient,
  containerId: string,
): Promise<ReadonlyArray<RootContainerGrant> | null> {
  const access = await runEngineReadFolderAccess(engineClient, containerId);
  return access.status === "read"
    ? access.grants.filter((grant) => !grant.inherited)
    : null;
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
  const runtime = useTearleadsRuntime();
  const engineClient = useIdentityEngineClient();
  const { containerStore } = useDeviceFirstContainerContents();
  const containerSnapshot = useTearleadsExternalStoreSnapshot(containerStore);
  const { log, logError } = useLog();

  const rootReady = hasReadyPersonalRootContainer({
    nodes: containerSnapshot.nodes,
    organizationId: runtime.auth.organizationId,
    ready: containerSnapshot.ready,
    rootContainerId: runtime.auth.rootContainerId ?? null,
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
      readDirectGrants: async (containerId) =>
        engineClient ? readDirectGrants(engineClient, containerId) : null,
      shareWithUser: (containerId, userId, accessLevel) =>
        containerStore.shareWithUser(containerId, userId, accessLevel),
    }),
    [containerStore, engineClient],
  );
  const targetUserId = target?.peerUserId;
  const rootContainerId = target?.rootContainerId;
  const scope = target?.scopeKey;
  const seed = useMemo<DemoSeed | null>(
    () =>
      enabled && targetUserId && rootContainerId && scope
        ? {
            attempt: (isCurrent) =>
              attemptPeerRootShareSeed(
                actions,
                rootContainerId,
                targetUserId,
                { log, logError },
                isCurrent,
              ),
            scope,
          }
        : null,
    [actions, enabled, log, logError, rootContainerId, scope, targetUserId],
  );
  useDemoSeedLoop(seed, ROOT_SHARE_SEED_MESSAGES);

  return null;
}
