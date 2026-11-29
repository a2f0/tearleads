import { expect, test } from "bun:test";
import { createContainerContentsTestRuntime } from "../../../../test/helpers/workflows/containerContentsTestRuntime";
import { createDomainScope } from "../../../data/shared/domainScope";
import type { ExecSql } from "../../../data/sqlite/sqlSchema";
import { createTestContainerState } from "../../../workflows/container-contents/container-state/containerState.testFixtures";
import type { ContainerContentsPersistence } from "../../../workflows/container-contents/containerPersistence";
import { rememberDestinationRole } from "../../../workflows/container-contents/remoteHydration/destination/destinationRoleCache";
import { createContainerContentsStoreState } from "../state";
import type { ContainerContentsStoreSyncAgent } from "../syncAgent";
import { findSystemContainerStateForRoot } from "./systemContainerLookup";
import { finalizeCreatedSystemContainer } from "./systemContainerPostCreate";

const ORG_ID = "org-1";
const ROOT_ID = "remote-root";
const SLOT = `sys_v1_${"s".repeat(43)}`;

function buildPostCreateFixture(options?: {
  readonly incidentThrows?: boolean | undefined;
  readonly onRebaseSave?:
    | ((
        state: ReturnType<typeof createContainerContentsStoreState>,
        container: ReturnType<typeof createTestContainerState>["container"],
      ) => void)
    | undefined;
}) {
  const execSql = (() => Promise.resolve([])) as ExecSql;
  const incidents: Array<{ error: unknown; operation: string }> = [];
  const loggedErrors: string[] = [];
  const reconciliations: unknown[] = [];
  const saveCalls: Array<{ container: unknown; options: unknown }> = [];
  let scheduleSyncCalls = 0;
  let scheduleRemoteHydrationCalls = 0;
  let state: ReturnType<typeof createContainerContentsStoreState>;
  const persistence = {
    reconcileLocalSystemContainer: async (
      _execSql: ExecSql,
      input: unknown,
    ) => {
      reconciliations.push(input);
    },
    saveContainer: async (
      _execSql: ExecSql,
      container: ReturnType<typeof createTestContainerState>["container"],
      _record: unknown,
      saveOptions?: unknown,
    ) => {
      saveCalls.push({ container, options: saveOptions });
      options?.onRebaseSave?.(state, container);
      return container;
    },
  } as unknown as ContainerContentsPersistence;
  const baseRuntime = createContainerContentsTestRuntime({
    containerId: "local-root",
    domainScope: createDomainScope(),
    execSql,
    logError: (message) => loggedErrors.push(String(message)),
    organizationId: ORG_ID,
    rootContainerId: ROOT_ID,
    userId: "victim-user",
  });
  const runtime = {
    ...baseRuntime,
    util: {
      ...baseRuntime.util,
      reportSecurityIncident: async (
        error: unknown,
        context: { operation: string },
      ) => {
        incidents.push({ error, operation: context.operation });
        if (options?.incidentThrows) {
          throw new Error("incident reporter offline");
        }
      },
    },
  };
  state = createContainerContentsStoreState(runtime, persistence);
  const syncAgent = {
    scheduleRemoteHydration: () => {
      scheduleRemoteHydrationCalls += 1;
    },
    scheduleSync: () => {
      scheduleSyncCalls += 1;
    },
  } as unknown as ContainerContentsStoreSyncAgent;
  return {
    execSql,
    getScheduleRemoteHydrationCalls: () => scheduleRemoteHydrationCalls,
    getScheduleSyncCalls: () => scheduleSyncCalls,
    incidents,
    loggedErrors,
    reconciliations,
    saveCalls,
    state,
    syncAgent,
  };
}

test("finalizeCreatedSystemContainer inserts locally without adoption when remote target is foreign-signed or uncached", async () => {
  // Case 1: Foreign-signed remote target -> refused, local candidate inserted, 1 signer_mismatch reported.
  const foreignFixture = buildPostCreateFixture({ incidentThrows: true });
  const remoteRoot = createTestContainerState({
    id: ROOT_ID,
    organizationId: ORG_ID,
    parentId: null,
  });
  const foreignTarget = createTestContainerState({
    id: "foreign-system",
    organizationId: ORG_ID,
    parentId: ROOT_ID,
  });
  foreignTarget.container.systemSlot = SLOT;
  rememberDestinationRole(foreignFixture.execSql, remoteRoot.container, {
    createSignerUserId: "victim-user",
    metadataDocumentId: `${ROOT_ID}-metadata`,
    parentId: null,
    rootContainerId: ROOT_ID,
    rootCreateManifestHash: "root-genesis",
    rootCreateSignerUserId: "victim-user",
    rootMetadataDocumentId: `${ROOT_ID}-metadata`,
    systemSlot: null,
  });
  rememberDestinationRole(foreignFixture.execSql, foreignTarget.container, {
    createSignerUserId: "attacker-user",
    metadataDocumentId: "foreign-system-metadata",
    parentId: ROOT_ID,
    rootContainerId: ROOT_ID,
    rootCreateManifestHash: "root-genesis",
    rootCreateSignerUserId: "victim-user",
    rootMetadataDocumentId: `${ROOT_ID}-metadata`,
    systemSlot: SLOT,
  });
  foreignFixture.state.containersById.set(ROOT_ID, remoteRoot);
  foreignFixture.state.containersById.set("foreign-system", foreignTarget);

  const localCandidate = createTestContainerState({
    id: "local-system",
    organizationId: "",
    parentId: "local-root",
    synced: false,
  });
  localCandidate.container.systemSlot = SLOT;

  const foreignResult = await finalizeCreatedSystemContainer({
    created: {
      containerState: localCandidate,
      initialUpdate: new Uint8Array(),
      shouldRequestSync: true,
    },
    logLabel: "test",
    state: foreignFixture.state,
    syncAgent: foreignFixture.syncAgent,
    systemSlot: SLOT,
  });
  expect(foreignResult?.adopted).toBe(false);
  expect(foreignFixture.reconciliations).toEqual([]);
  expect(foreignFixture.state.containersById.has("local-system")).toBe(true);
  expect(foreignFixture.incidents).toEqual([
    {
      error: expect.objectContaining({ code: "signer_mismatch" }),
      operation: "container.system.reconcile",
    },
  ]);
  // A subsequent lookup with the verified root passed in must still refuse the
  // foreign-signed remote target (even though it appeared earlier in Map order).
  expect(
    findSystemContainerStateForRoot(foreignFixture.state, SLOT, remoteRoot)
      ?.container.id,
  ).toBe("local-system");

  // Case 2: Uncached remote target -> refused, local candidate inserted, 0 incidents.
  const uncachedFixture = buildPostCreateFixture();
  rememberDestinationRole(uncachedFixture.execSql, remoteRoot.container, {
    createSignerUserId: "victim-user",
    metadataDocumentId: `${ROOT_ID}-metadata`,
    parentId: null,
    rootContainerId: ROOT_ID,
    rootCreateManifestHash: "root-genesis",
    rootCreateSignerUserId: "victim-user",
    rootMetadataDocumentId: `${ROOT_ID}-metadata`,
    systemSlot: null,
  });
  uncachedFixture.state.containersById.set(ROOT_ID, remoteRoot);
  uncachedFixture.state.containersById.set("foreign-system", foreignTarget);

  const uncachedCandidate = createTestContainerState({
    id: "local-system-uncached",
    organizationId: "",
    parentId: "local-root",
    synced: false,
  });
  uncachedCandidate.container.systemSlot = SLOT;
  const uncachedResult = await finalizeCreatedSystemContainer({
    created: {
      containerState: uncachedCandidate,
      initialUpdate: new Uint8Array(),
      shouldRequestSync: true,
    },
    logLabel: "test",
    state: uncachedFixture.state,
    syncAgent: uncachedFixture.syncAgent,
    systemSlot: SLOT,
  });
  expect(uncachedResult?.adopted).toBe(false);
  expect(uncachedFixture.reconciliations).toEqual([]);
  expect(
    uncachedFixture.state.containersById.has("local-system-uncached"),
  ).toBe(true);
  // Rebasing while an uncached remote target exists retargets the create intent
  // to the verified remote root with an awaitingParentListing hold and queues
  // child-lane verification instead of leaving the intent on the deleted root.
  expect(uncachedFixture.saveCalls).toHaveLength(1);
  expect(
    (
      uncachedFixture.saveCalls[0]?.options as {
        createIntent?: {
          awaitParentListing?: boolean;
          parentContainerId?: string;
        };
      }
    )?.createIntent,
  ).toEqual({
    awaitParentListing: true,
    parentContainerId: ROOT_ID,
  });
  expect(uncachedFixture.getScheduleSyncCalls()).toBe(0);
  expect(
    uncachedFixture.state.containerParentIdsNeedingHydration.has(ROOT_ID),
  ).toBe(true);
  expect(uncachedFixture.getScheduleRemoteHydrationCalls()).toBe(1);
  expect(uncachedFixture.incidents).toEqual([]);
});

test("finalizeCreatedSystemContainer rebases onto a verified root and inserts locally before reporting a rejected target", async () => {
  const events: string[] = [];
  const foreignTarget = createTestContainerState({
    id: "late-foreign-system",
    organizationId: ORG_ID,
    parentId: ROOT_ID,
  });
  foreignTarget.container.systemSlot = SLOT;
  const fixture = buildPostCreateFixture({
    onRebaseSave: (state) => {
      // Simulate the foreign remote system container arriving while the rebase save runs.
      state.containersById.set(foreignTarget.container.id, foreignTarget);
    },
  });
  const baseReport = fixture.state.runtime.util.reportSecurityIncident;
  fixture.state.runtime = {
    ...fixture.state.runtime,
    util: {
      ...fixture.state.runtime.util,
      reportSecurityIncident: async (error, context) => {
        events.push(
          fixture.state.containersById.has("local-rebased-system")
            ? "reported-after-insert"
            : "reported-before-insert",
        );
        return baseReport?.(error, context);
      },
    },
  };
  const remoteRoot = createTestContainerState({
    id: ROOT_ID,
    organizationId: ORG_ID,
    parentId: null,
  });
  rememberDestinationRole(fixture.execSql, remoteRoot.container, {
    createSignerUserId: "victim-user",
    metadataDocumentId: `${ROOT_ID}-metadata`,
    parentId: null,
    rootContainerId: ROOT_ID,
    rootCreateManifestHash: "root-genesis",
    rootCreateSignerUserId: "victim-user",
    rootMetadataDocumentId: `${ROOT_ID}-metadata`,
    systemSlot: null,
  });
  rememberDestinationRole(fixture.execSql, foreignTarget.container, {
    createSignerUserId: "attacker-user",
    metadataDocumentId: "late-foreign-metadata",
    parentId: ROOT_ID,
    rootContainerId: ROOT_ID,
    rootCreateManifestHash: "root-genesis",
    rootCreateSignerUserId: "victim-user",
    rootMetadataDocumentId: `${ROOT_ID}-metadata`,
    systemSlot: SLOT,
  });
  fixture.state.containersById.set(ROOT_ID, remoteRoot);

  const localCandidate = createTestContainerState({
    id: "local-rebased-system",
    organizationId: "",
    parentId: "local-root",
    synced: false,
  });
  localCandidate.container.systemSlot = SLOT;

  const result = await finalizeCreatedSystemContainer({
    created: {
      containerState: localCandidate,
      initialUpdate: new Uint8Array(),
      shouldRequestSync: true,
    },
    logLabel: "test",
    state: fixture.state,
    syncAgent: fixture.syncAgent,
    systemSlot: SLOT,
  });
  expect(result?.adopted).toBe(false);
  expect(result?.containerState.container.parentId).toBe(ROOT_ID);
  expect(result?.containerState.container.organizationId).toBe(ORG_ID);
  expect(fixture.reconciliations).toEqual([]);
  expect(events).toEqual(["reported-after-insert"]);
  expect(fixture.incidents).toEqual([
    {
      error: expect.objectContaining({ code: "signer_mismatch" }),
      operation: "container.system.reconcile",
    },
  ]);
});

test("finalizeCreatedSystemContainer inserts synchronously after rebase save without a microtask gap", async () => {
  const observedInsertedBeforeNextMicrotask: boolean[] = [];
  const fixture = buildPostCreateFixture({
    onRebaseSave: (state) => {
      // M1 runs before `rebaseCreatedSystemContainerOntoRemoteRoot` resumes;
      // M2 runs after it resolves; M3 runs immediately after the resumption
      // turn of `finalizeRebasedSystemContainer`, so it observes the inserted
      // candidate if and only if find -> verdict -> insert had zero extra awaits.
      queueMicrotask(() => {
        queueMicrotask(() => {
          queueMicrotask(() => {
            observedInsertedBeforeNextMicrotask.push(
              state.containersById.has("local-sync-rebase"),
            );
            state.containersById.delete(ROOT_ID);
          });
        });
      });
    },
  });
  const remoteRoot = createTestContainerState({
    id: ROOT_ID,
    organizationId: ORG_ID,
    parentId: null,
  });
  rememberDestinationRole(fixture.execSql, remoteRoot.container, {
    createSignerUserId: "victim-user",
    metadataDocumentId: `${ROOT_ID}-metadata`,
    parentId: null,
    rootContainerId: ROOT_ID,
    rootCreateManifestHash: "root-genesis",
    rootCreateSignerUserId: "victim-user",
    rootMetadataDocumentId: `${ROOT_ID}-metadata`,
    systemSlot: null,
  });
  fixture.state.containersById.set(ROOT_ID, remoteRoot);

  const localCandidate = createTestContainerState({
    id: "local-sync-rebase",
    organizationId: "",
    parentId: "local-root",
    synced: false,
  });
  localCandidate.container.systemSlot = SLOT;

  const result = await finalizeCreatedSystemContainer({
    created: {
      containerState: localCandidate,
      initialUpdate: new Uint8Array(),
      shouldRequestSync: true,
    },
    logLabel: "test",
    state: fixture.state,
    syncAgent: fixture.syncAgent,
    systemSlot: SLOT,
  });
  expect(result?.adopted).toBe(false);
  expect(observedInsertedBeforeNextMicrotask).toEqual([true]);
});
