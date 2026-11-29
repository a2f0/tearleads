import { expect, test } from "bun:test";
import type { ContainerSystemSlot } from "@tearleads/validators/containerSystemSlot";
import { createContainerContentsTestRuntime } from "../../../../test/helpers/workflows/containerContentsTestRuntime";
import { createDomainScope } from "../../../data/shared/domainScope";
import type { ExecSql } from "../../../data/sqlite/sqlSchema";
import { createTestContainerState } from "../../../workflows/container-contents/container-state/containerState.testFixtures";
import { deriveSystemContainerId } from "../../../workflows/container-contents/container-state/create/createChild";
import type { ContainerContentsPersistence } from "../../../workflows/container-contents/containerPersistence";
import { rememberDestinationRole } from "../../../workflows/container-contents/remoteHydration/destination/destinationRoleCache";
import {
  invalidateRemoteContainerWrites,
  trackRemoteContainerWrite,
} from "../remoteWrites/remoteWriteGuards";
import {
  createContainerContentsStoreState,
  updateContainerContentsSnapshot,
} from "../state";
import type { ContainerContentsStoreSyncAgent } from "../syncAgent";
import { ensureSystemContainer } from "./index";

const ORG_ID = "org-1";
const ROOT_ID = "00000000-0000-4000-8000-000000000001";
const SLOT = `sys_v1_${"u".repeat(43)}` as ContainerSystemSlot;

async function buildVerifiedRootWithRemoteChildFixture(options?: {
  readonly onRequestRemoteHydration?:
    | ((execSql: ExecSql, childId: string) => Promise<void>)
    | undefined;
}) {
  const execSql = (() => Promise.resolve([])) as ExecSql;
  const derivedChildId = await deriveSystemContainerId({
    parentContainerId: ROOT_ID,
    systemSlot: SLOT,
  });
  const savedContainers: unknown[] = [];
  const hydrationRequests: unknown[] = [];
  const persistence = {
    saveContainer: async (_execSql: ExecSql, container: unknown) => {
      savedContainers.push(container);
      return container;
    },
    saveContainerWithPendingUpdate: async (
      _execSql: ExecSql,
      container: unknown,
    ) => {
      savedContainers.push(container);
      return container;
    },
  } as unknown as ContainerContentsPersistence;
  const baseRuntime = createContainerContentsTestRuntime({
    containerId: ROOT_ID,
    domainScope: createDomainScope(),
    execSql,
    organizationId: ORG_ID,
    rootContainerId: ROOT_ID,
    userId: "victim-user",
  });
  const runtime = {
    ...baseRuntime,
    auth: { ...baseRuntime.auth, isAuthenticated: true },
    infra: { ...baseRuntime.infra, dbStatus: "ready" as const },
    state: { ...baseRuntime.state, online: true },
  };
  const state = createContainerContentsStoreState(runtime, persistence);
  state.initialized = true;
  state.snapshot = { ...state.snapshot, ready: true };

  const remoteRoot = createTestContainerState({
    id: ROOT_ID,
    organizationId: ORG_ID,
    parentId: null,
  });
  const remoteChild = createTestContainerState({
    id: derivedChildId,
    organizationId: ORG_ID,
    parentId: ROOT_ID,
  });
  remoteChild.container.systemSlot = SLOT;
  rememberDestinationRole(execSql, remoteRoot.container, {
    createSignerUserId: "victim-user",
    metadataDocumentId: `${ROOT_ID}-metadata`,
    parentId: null,
    rootContainerId: ROOT_ID,
    rootCreateManifestHash: "root-genesis",
    rootCreateSignerUserId: "victim-user",
    rootMetadataDocumentId: `${ROOT_ID}-metadata`,
    systemSlot: null,
  });
  state.containersById.set(ROOT_ID, remoteRoot);
  state.containersById.set(derivedChildId, remoteChild);
  updateContainerContentsSnapshot(state);

  const syncAgent = {
    requestRemoteHydration: async (request: unknown) => {
      hydrationRequests.push(request);
      if (options?.onRequestRemoteHydration) {
        await options.onRequestRemoteHydration(execSql, derivedChildId);
      }
    },
    scheduleRemoteHydration: () => undefined,
    scheduleSync: () => undefined,
  } as unknown as ContainerContentsStoreSyncAgent;

  return {
    derivedChildId,
    execSql,
    hydrationRequests,
    remoteChild,
    remoteRoot,
    savedContainers,
    state,
    syncAgent,
  };
}

test("ensureSystemContainer defers creation instead of overwriting an uncached remote system child", async () => {
  // deferRemoteBootstrap skips probing: must not clobber the remote child.
  const deferredFixture = await buildVerifiedRootWithRemoteChildFixture();
  const deferredResult = await ensureSystemContainer(
    deferredFixture.state,
    deferredFixture.syncAgent,
    SLOT,
    "Trash",
    { deferRemoteBootstrap: true },
  );
  expect(deferredResult).toBeNull();
  expect(deferredFixture.savedContainers).toEqual([]);
  expect(
    deferredFixture.state.containersById.get(deferredFixture.derivedChildId),
  ).toBe(deferredFixture.remoteChild);

  // Online probe failure must also leave the remote child untouched.
  const failedProbeFixture = await buildVerifiedRootWithRemoteChildFixture({
    onRequestRemoteHydration: async () => {
      throw new Error("network unavailable");
    },
  });
  const failedProbeResult = await ensureSystemContainer(
    failedProbeFixture.state,
    failedProbeFixture.syncAgent,
    SLOT,
    "Trash",
  );
  expect(failedProbeResult).toBeNull();
  expect(failedProbeFixture.hydrationRequests).toHaveLength(1);
  expect(failedProbeFixture.savedContainers).toEqual([]);
  expect(
    failedProbeFixture.state.containersById.get(
      failedProbeFixture.derivedChildId,
    ),
  ).toBe(failedProbeFixture.remoteChild);

  // When the probe verifies the child, ensureSystemContainer returns it.
  const verifiedProbeFixture = await buildVerifiedRootWithRemoteChildFixture({
    onRequestRemoteHydration: async (execSql, childId) => {
      rememberDestinationRole(
        execSql,
        { id: childId, organizationId: ORG_ID },
        {
          createSignerUserId: "victim-user",
          metadataDocumentId: `${childId}-metadata`,
          parentId: ROOT_ID,
          rootContainerId: ROOT_ID,
          rootCreateManifestHash: "root-genesis",
          rootCreateSignerUserId: "victim-user",
          rootMetadataDocumentId: `${ROOT_ID}-metadata`,
          systemSlot: SLOT,
        },
      );
    },
  });
  const verifiedResult = await ensureSystemContainer(
    verifiedProbeFixture.state,
    verifiedProbeFixture.syncAgent,
    SLOT,
    "Trash",
  );
  expect(verifiedResult?.id).toBe(verifiedProbeFixture.derivedChildId);
  expect(verifiedProbeFixture.savedContainers).toEqual([]);
});

test("ensureSystemContainer never overwrites a foreign remote child occupying the deterministic slot id", async () => {
  const fixture = await buildVerifiedRootWithRemoteChildFixture();
  rememberDestinationRole(fixture.execSql, fixture.remoteChild.container, {
    createSignerUserId: "attacker-user",
    metadataDocumentId: `${fixture.derivedChildId}-metadata`,
    parentId: ROOT_ID,
    rootContainerId: ROOT_ID,
    rootCreateManifestHash: "root-genesis",
    rootCreateSignerUserId: "victim-user",
    rootMetadataDocumentId: `${ROOT_ID}-metadata`,
    systemSlot: SLOT,
  });

  const result = await ensureSystemContainer(
    fixture.state,
    fixture.syncAgent,
    SLOT,
    "Trash",
    { deferRemoteBootstrap: true },
  );
  expect(result).toBeNull();
  expect(fixture.savedContainers).toEqual([]);
  expect(fixture.state.containersById.get(fixture.derivedChildId)).toBe(
    fixture.remoteChild,
  );
});

test("invalidateRemoteContainerWrites still tracks edits under an uncached remote system child", async () => {
  const fixture = await buildVerifiedRootWithRemoteChildFixture();
  const nestedChild = createTestContainerState({
    id: "nested-under-uncached-system",
    organizationId: ORG_ID,
    parentId: fixture.derivedChildId,
  });
  fixture.state.containersById.set(nestedChild.container.id, nestedChild);

  const tracked = trackRemoteContainerWrite(fixture.state, {
    rootId: ROOT_ID,
    systemSlot: SLOT,
  });
  try {
    invalidateRemoteContainerWrites(fixture.state, [nestedChild.container.id]);
    expect(tracked.changed()).toBe(true);
  } finally {
    tracked.dispose();
  }
});
