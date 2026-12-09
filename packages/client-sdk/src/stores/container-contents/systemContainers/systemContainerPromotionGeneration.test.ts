import { expect, test } from "bun:test";
import { bytesToBase64 } from "@tearleads/encoding";
import { createTestExecSql } from "@tearleads/test-utils";
import { createContainerContentsTestRuntime } from "../../../../test/helpers/workflows/containerContentsTestRuntime";
import { createDomainScope } from "../../../data/shared/domainScope";
import { createTestContainerState } from "../../../workflows/container-contents/container-state/containerState.testFixtures";
import {
  type ContainerContentsPersistence,
  ContainerSyncWatermarkRepository,
  createContainerParentSyncLane,
  defaultContainerContentsPersistence,
} from "../../../workflows/container-contents/containerPersistence";
import type { ContainerState } from "../../../workflows/container-contents/remoteHydration";
import { rememberDestinationRole } from "../../../workflows/container-contents/remoteHydration/destination/destinationRoleCache";
import { createContainerContentsStoreState } from "../state";
import type { ContainerContentsStoreSyncAgent } from "../syncAgent";
import type { ContainerContentsStoreState } from "../types";
import { updateExistingSystemContainer } from "./existingSystemContainer";
import { promoteExistingLocalSystemContainerSync } from "./systemContainerPromotion";

test("system promotion persists its create intent and initial update together", async () => {
  const metadataUpdate = new Uint8Array([1, 2, 3]);
  const containerState = {
    container: {
      id: "local-system",
      organizationId: "organization",
      parentId: "root",
      systemSlot: "sys_v1_bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
    },
    record: {
      documentId: null,
      metadataUpdates: bytesToBase64(metadataUpdate),
    },
  } as ContainerState;
  const persistence = {
    listPendingCreateIntents: async () => [],
    listPendingUpdates: async () => [],
  } as unknown as ContainerContentsPersistence;
  const state = {
    persistence,
    runtime: {
      auth: { isAuthenticated: true },
      infra: { execSql: async () => [] },
      util: { log: () => undefined },
    },
  } as unknown as ContainerContentsStoreState;
  let current = true;
  let scheduleCount = 0;
  const promotions: Array<{
    metadataUpdate?: Uint8Array | undefined;
    parentContainerId: string;
    queueCreateIntent: boolean;
  }> = [];

  const promoted = await promoteExistingLocalSystemContainerSync({
    containerState,
    isCurrent: () => current,
    logLabel: "Container contents",
    options: {},
    persistPromotion: async (_candidate, promotion) => {
      promotions.push(promotion);
      current = false;
      return false;
    },
    rootState: null,
    state,
    syncAgent: {
      scheduleSync: () => {
        scheduleCount += 1;
      },
    } as unknown as ContainerContentsStoreSyncAgent,
  });

  expect(promoted).toBe(false);
  expect(promotions).toEqual([
    {
      metadataUpdate,
      parentContainerId: "root",
      queueCreateIntent: true,
    },
  ]);
  expect(scheduleCount).toBe(0);
});

test("updateExistingSystemContainer persists awaitingParentListing hold only while its remote root lane is unlisted", async () => {
  const { close, execSql } = await createTestExecSql(
    "system-promotion-await-parent-listing",
  );
  try {
    await defaultContainerContentsPersistence.ensureSchema(execSql);
    const rootId = "remote-root";
    const orgId = "organization";
    const userId = "user-1";
    const runtime = createContainerContentsTestRuntime({
      containerId: rootId,
      domainScope: createDomainScope(),
      execSql,
      organizationId: orgId,
      rootContainerId: rootId,
      userId,
    });
    const state = createContainerContentsStoreState(
      runtime,
      defaultContainerContentsPersistence,
    );
    const remoteRoot = createTestContainerState({
      id: rootId,
      organizationId: orgId,
      parentId: null,
    });
    rememberDestinationRole(execSql, remoteRoot.container, {
      createSignerUserId: userId,
      metadataDocumentId: `${rootId}-metadata`,
      parentId: null,
      rootContainerId: rootId,
      rootCreateManifestHash: "root-genesis",
      rootCreateSignerUserId: userId,
      rootMetadataDocumentId: `${rootId}-metadata`,
      systemSlot: null,
    });
    state.containersById.set(rootId, remoteRoot);

    const syncAgent = {
      scheduleSync: () => undefined,
    } as unknown as ContainerContentsStoreSyncAgent;

    const unlistedLocal = createTestContainerState({
      id: "local-system-unlisted",
      organizationId: orgId,
      parentId: rootId,
      synced: false,
    });
    unlistedLocal.container.systemSlot =
      "sys_v1_bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
    state.containersById.set(unlistedLocal.container.id, unlistedLocal);
    await defaultContainerContentsPersistence.saveContainer(
      execSql,
      unlistedLocal.container,
      unlistedLocal.record,
    );

    const unlistedPromoted = await updateExistingSystemContainer(
      state,
      syncAgent,
      unlistedLocal,
      {},
      () => true,
    );
    expect(unlistedPromoted?.id).toBe(unlistedLocal.container.id);
    const intentsBeforeListing =
      await defaultContainerContentsPersistence.listPendingCreateIntents(
        execSql,
      );
    expect(intentsBeforeListing).toEqual([
      expect.objectContaining({
        containerId: unlistedLocal.container.id,
        hold: {
          since: expect.any(String),
          status: "awaitingParentListing",
        },
        parentContainerId: rootId,
      }),
    ]);

    await new ContainerSyncWatermarkRepository(execSql).markChecked(
      createContainerParentSyncLane(rootId),
    );
    const listedLocal = createTestContainerState({
      id: "local-system-listed",
      organizationId: orgId,
      parentId: rootId,
      synced: false,
    });
    listedLocal.container.systemSlot =
      "sys_v1_ccccccccccccccccccccccccccccccccccccccccccc";
    state.containersById.set(listedLocal.container.id, listedLocal);
    await defaultContainerContentsPersistence.saveContainer(
      execSql,
      listedLocal.container,
      listedLocal.record,
    );

    const listedPromoted = await updateExistingSystemContainer(
      state,
      syncAgent,
      listedLocal,
      {},
      () => true,
    );
    expect(listedPromoted?.id).toBe(listedLocal.container.id);
    const intentsAfterListing =
      await defaultContainerContentsPersistence.listPendingCreateIntents(
        execSql,
      );
    expect(
      intentsAfterListing.find(
        (intent) => intent.containerId === listedLocal.container.id,
      ),
    ).toEqual(
      expect.objectContaining({
        containerId: listedLocal.container.id,
        hold: { status: "none" },
        parentContainerId: rootId,
      }),
    );
  } finally {
    await close();
  }
});
