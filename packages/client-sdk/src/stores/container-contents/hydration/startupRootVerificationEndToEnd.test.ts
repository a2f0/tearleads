import { expect, test } from "bun:test";
import { bytesToBase64 } from "@tearleads/encoding";
import { exportAllUpdates } from "@tearleads/loro";
import { createMockApiClient } from "@tearleads/test-utils";
import { createParentProjection } from "../../../../test/helpers/data/containerFixtures";
import { createTestTrustedUserIdentityResolver } from "../../../../test/helpers/data/trustedUserIdentity";
import { withTestExecSql } from "../../../../test/helpers/data/withTestExecSql";
import { createContainerContentsTestRuntime } from "../../../../test/helpers/workflows/containerContentsTestRuntime";
import { loadVerifiedSessionRoles } from "../../../data/persistence/container-contents/verifiedSessionRootPersistence";
import { createDomainScope } from "../../../data/shared/domainScope";
import {
  ContainerSyncWatermarkRepository,
  createContainerParentSyncLane,
  defaultContainerContentsPersistence,
} from "../../../workflows/container-contents/containerPersistence";
import { loadLocalContainerStates } from "../../../workflows/container-contents/localState";
import { createContainerMetadataDocument } from "../../../workflows/container-contents/metadata/containerMetadataDocument";
import {
  acknowledgedRootNeedsVerification,
  hydrateRemoteContainers,
} from "../../../workflows/container-contents/remoteHydration";
import {
  cachedDestinationRole,
  rememberDestinationRole,
} from "../../../workflows/container-contents/remoteHydration/destination/destinationRoleCache";
import { applyIdsOnlyParentLanePage } from "../../../workflows/container-contents/remoteHydration/remoteContainers/applyIdsOnlyParentLanePage";
import type { ContainerParentHydrationLane } from "../../../workflows/container-contents/remoteHydration/types";
import { recoverStoreStaleRoot } from "../documentWork/documentRecovery";
import { createContainerContentsStoreState } from "../state";
import { findRootContainerState } from "../systemContainers/systemContainerLookup";
import { inspectStartupHydration } from "./startupHydration";

test("upgraded startup with fresh root watermark runs full root verification, caches role, and completes stale-root recovery", async () => {
  const parent = await createParentProjection();
  const rootId = parent.projection.containerId;
  const organizationId = parent.projection.organizationId;
  const metadataDocumentId = String(
    Reflect.get(parent.projection.path[0]?.state ?? {}, "metadataDocumentId"),
  );
  const listedRoot = {
    createdAt: "2026-09-13T00:00:00.000Z",
    depth: 0,
    effectiveAccessLevel: "admin" as const,
    id: rootId,
    metadataAccessEpoch: 1,
    metadataAccessStateHash: `${rootId}-state-hash`,
    metadataDocumentId,
    metadataReferencedPrincipals: [],
    metadataUpdateCount: 0,
    organizationId,
    parentId: null,
    systemSlot: null,
    updatedAt: "2026-09-13T00:00:00.000Z",
  };

  await withTestExecSql("startup-root-verification-e2e", async (execSql) => {
    await defaultContainerContentsPersistence.ensureSchema(execSql);
    const doc = await createContainerMetadataDocument(rootId);
    await defaultContainerContentsPersistence.saveContainer(
      execSql,
      {
        effectiveAccessLevel: "admin",
        icon: null,
        id: rootId,
        metadataDocumentId,
        name: "/",
        organizationId,
        parentId: null,
        systemSlot: null,
      },
      {
        accessEpoch: 1,
        accessStateHash: `${rootId}-state-hash`,
        contentKeyBundle: null,
        documentId: metadataDocumentId,
        documentKekTargets: null,
        documentManifestBundle: null,
        id: rootId,
        lastCommitLsn: "1",
        metadataUpdates: bytesToBase64(exportAllUpdates(doc)),
        snapshotEndVersion: "",
      },
    );

    // Save both a fresh (<15 min) root-lane check AND a persisted root watermark
    // so an ordinary watermarked listing would return 0 unchanged items.
    const watermarks = new ContainerSyncWatermarkRepository(execSql);
    const rootLane = createContainerParentSyncLane(null);
    await watermarks.saveWatermark(rootLane, {
      id: rootId,
      updatedAt: "2026-09-13T00:00:00.000Z",
    });
    await watermarks.markChecked(rootLane);

    let fullRootListingCalls = 0;
    const adoptedRootIds: string[] = [];
    const reassignedTargets: string[] = [];
    const baseRuntime = createContainerContentsTestRuntime({
      apiClient: createMockApiClient({
        getContainerWriterProjection: async () => parent.projection,
        listContainerParentLanes: async ({ lanes }) => ({
          results: lanes.map((lane) => {
            if (lane.parentId === null && lane.watermark === null) {
              fullRootListingCalls += 1;
              return {
                laneId: lane.laneId,
                page: {
                  hasMore: false,
                  items: [listedRoot],
                  nextWatermark: {
                    id: rootId,
                    updatedAt: listedRoot.updatedAt,
                  },
                  tombstones: [],
                },
              };
            }
            // Watermarked listing returns nothing for an unchanged root!
            return {
              laneId: lane.laneId,
              page: {
                hasMore: false,
                items: [],
                nextWatermark: lane.watermark,
                tombstones: [],
              },
            };
          }),
        }),
      }),
      containerId: "stale-deleted-root",
      defaultOrganizationId: organizationId,
      domainScope: createDomainScope(),
      execSql,
      online: true,
      organizationId,
      resolveTrustedUserIdentity: createTestTrustedUserIdentityResolver({
        encapsulationPublicKey: parent.encapsulationPublicKey,
        signingKeyFingerprint: parent.author.signerKeyFingerprint,
        signingPublicKey: parent.signingPublicKey,
        userId: parent.userId,
      }),
      rootContainerId: rootId,
      userId: parent.userId,
    });
    const runtime = {
      ...baseRuntime,
      adoptRootContainer: (input: {
        readonly expectedContainerId: string;
        readonly nextContainerId: string;
      }) => {
        adoptedRootIds.push(input.nextContainerId);
        return true;
      },
    };
    const persistence = {
      ...defaultContainerContentsPersistence,
      reassignContainerDocuments: async (
        _execSql: typeof execSql,
        input: { readonly toContainerId: string },
      ) => {
        reassignedTargets.push(input.toContainerId);
      },
    };

    const loaded = await loadLocalContainerStates({ persistence, runtime });
    const state = createContainerContentsStoreState(runtime, persistence);
    for (const entry of loaded) {
      state.containersById.set(entry.container.id, entry);
    }

    // Before hydration: empty verified_session_roots refuses the root, and startup queues null.
    expect(findRootContainerState(state)).toBeNull();
    await inspectStartupHydration({ state });
    expect(state.rootLaneHydrated).toBe(false);
    expect([...state.containerParentIdsNeedingHydration]).toEqual([null]);

    // Running root-lane hydration MUST issue an unwatermarked full root listing,
    // verify the destination, cache the live role, and persist verified_session_roots.
    await hydrateRemoteContainers({
      host: {
        persistContainerState: async (containerState) => ({
          record: containerState.record,
          status: "persisted" as const,
        }),
        updateSnapshot: () => undefined,
      },
      onFullyHydrated: () => {
        state.rootLaneHydrated = true;
      },
      parentIds: [...state.containerParentIdsNeedingHydration],
      state,
    });

    expect(fullRootListingCalls).toBe(1);
    expect(
      cachedDestinationRole(execSql, { id: rootId, organizationId }),
    ).toBeDefined();
    expect(await loadVerifiedSessionRoles(execSql)).toHaveLength(1);
    expect(findRootContainerState(state)?.container.id).toBe(rootId);

    // Stale-root recovery now succeeds immediately instead of looping on verification-pending.
    await expect(recoverStoreStaleRoot(state)).resolves.toBe("reassigned");
    expect(adoptedRootIds).toEqual([rootId]);
    expect(reassignedTargets).toEqual([rootId]);
  });
});

test("default-org root with null rootContainerId recovers via full root verification and idsOnly fallback, while live foreign root stops looping", async () => {
  const parent = await createParentProjection();
  const rootId = parent.projection.containerId;
  const organizationId = parent.projection.organizationId;
  const metadataDocumentId = String(
    Reflect.get(parent.projection.path[0]?.state ?? {}, "metadataDocumentId"),
  );
  const listedRoot = {
    createdAt: "2026-09-13T00:00:00.000Z",
    depth: 0,
    effectiveAccessLevel: "admin" as const,
    id: rootId,
    metadataAccessEpoch: 1,
    metadataAccessStateHash: `${rootId}-state-hash`,
    metadataDocumentId,
    metadataReferencedPrincipals: [],
    metadataUpdateCount: 0,
    organizationId,
    parentId: null,
    systemSlot: null,
    updatedAt: "2026-09-13T00:00:00.000Z",
  };

  await withTestExecSql("startup-default-org-null-root", async (execSql) => {
    await defaultContainerContentsPersistence.ensureSchema(execSql);
    const doc = await createContainerMetadataDocument(rootId);
    await defaultContainerContentsPersistence.saveContainer(
      execSql,
      {
        effectiveAccessLevel: "admin",
        icon: null,
        id: rootId,
        metadataDocumentId,
        name: "/",
        organizationId,
        parentId: null,
        serverCreatedAt: "2026-09-13T00:00:00.000Z",
        systemSlot: null,
      },
      {
        accessEpoch: 1,
        accessStateHash: `${rootId}-state-hash`,
        contentKeyBundle: null,
        documentId: metadataDocumentId,
        documentKekTargets: null,
        documentManifestBundle: null,
        id: rootId,
        lastCommitLsn: "1",
        metadataUpdates: bytesToBase64(exportAllUpdates(doc)),
        snapshotEndVersion: "",
      },
    );
    const watermarks = new ContainerSyncWatermarkRepository(execSql);
    const rootLane = createContainerParentSyncLane(null);
    await watermarks.saveWatermark(rootLane, {
      id: rootId,
      updatedAt: "2026-09-13T00:00:00.000Z",
    });
    await watermarks.markChecked(rootLane);

    let fullRootListingCalls = 0;
    const runtime = createContainerContentsTestRuntime({
      apiClient: createMockApiClient({
        getContainerWriterProjection: async () => parent.projection,
        listContainerParentLanes: async ({ lanes }) => ({
          results: lanes.map((lane) => {
            if (lane.parentId === null && lane.watermark === null) {
              fullRootListingCalls += 1;
              return {
                laneId: lane.laneId,
                page: {
                  hasMore: false,
                  items: [listedRoot],
                  nextWatermark: {
                    id: rootId,
                    updatedAt: listedRoot.updatedAt,
                  },
                  tombstones: [],
                },
              };
            }
            return {
              laneId: lane.laneId,
              page: {
                hasMore: false,
                items: [],
                nextWatermark: lane.watermark,
                tombstones: [],
              },
            };
          }),
        }),
      }),
      containerId: null,
      defaultOrganizationId: organizationId,
      domainScope: createDomainScope(),
      execSql,
      online: true,
      organizationId,
      resolveTrustedUserIdentity: createTestTrustedUserIdentityResolver({
        encapsulationPublicKey: parent.encapsulationPublicKey,
        signingKeyFingerprint: parent.author.signerKeyFingerprint,
        signingPublicKey: parent.signingPublicKey,
        userId: parent.userId,
      }),
      rootContainerId: null,
      userId: parent.userId,
    });
    const loaded = await loadLocalContainerStates({
      persistence: defaultContainerContentsPersistence,
      runtime,
    });
    const state = createContainerContentsStoreState(
      runtime,
      defaultContainerContentsPersistence,
    );
    for (const entry of loaded) {
      state.containersById.set(entry.container.id, entry);
    }

    // With rootContainerId=null in the default org, startup + idsOnly both force full verification.
    expect(findRootContainerState(state)).toBeNull();
    expect(acknowledgedRootNeedsVerification(state)).toBe(true);
    const queued: ContainerParentHydrationLane[] = [];
    await applyIdsOnlyParentLanePage({
      fetchedPage: {
        kind: "idsPage",
        lane: { idsOnly: true, parentId: null, watermark: null },
        response: {
          hasMore: false,
          items: [
            {
              effectiveAccessLevel: "admin",
              id: rootId,
              organizationId,
              parentId: null,
            },
          ],
          nextWatermark: null,
        },
        syncLane: rootLane,
      },
      fullRootFallbackQueued: { queued: false },
      queueContinuationLane: (lane) => queued.push(lane),
      state,
    });
    expect(queued).toEqual([
      expect.objectContaining({
        membershipOnly: true,
        parentId: null,
        watermark: null,
      }),
    ]);

    await inspectStartupHydration({ state });
    expect(state.rootLaneHydrated).toBe(false);
    await hydrateRemoteContainers({
      host: {
        persistContainerState: async (containerState) => ({
          record: containerState.record,
          status: "persisted" as const,
        }),
        updateSnapshot: () => undefined,
      },
      parentIds: [...state.containerParentIdsNeedingHydration],
      state,
    });
    expect(fullRootListingCalls).toBe(1);
    expect(findRootContainerState(state)?.container.id).toBe(rootId);
    expect(acknowledgedRootNeedsVerification(state)).toBe(false);

    // Once a foreign-created root is live-cached, it must NOT loop on unwatermarked re-listings.
    rememberDestinationRole(
      execSql,
      { id: rootId, organizationId },
      {
        createSignerUserId: "attacker-user",
        metadataDocumentId,
        parentId: null,
        rootContainerId: rootId,
        rootCreateManifestHash: "attacker-genesis",
        rootCreateSignerUserId: "attacker-user",
        rootMetadataDocumentId: metadataDocumentId,
        systemSlot: null,
      },
    );
    expect(acknowledgedRootNeedsVerification(state)).toBe(false);
  });
});
