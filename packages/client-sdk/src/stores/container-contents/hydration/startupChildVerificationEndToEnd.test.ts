import { expect, test } from "bun:test";
import { bytesToBase64 } from "@tearleads/encoding";
import { exportAllUpdates } from "@tearleads/loro";
import { createMockApiClient } from "@tearleads/test-utils";
import { deriveOrganizationTrashSystemSlot } from "@tearleads/validators/containerSystemSlot";
import {
  createParentProjection,
  createParentProjectionUserKeyResolver,
  SIGNED_AT,
} from "../../../../test/helpers/data/containerFixtures";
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
  hydrateRemoteContainers,
  sessionRootChildLaneNeedsVerification,
} from "../../../workflows/container-contents/remoteHydration";
import {
  cachedDestinationRole,
  persistVerifiedSessionRole,
} from "../../../workflows/container-contents/remoteHydration/destination/destinationRoleCache";
import {
  buildMaterializedContainerCreatePlan,
  childContainerWriterProjectionFromCreatePlan,
} from "../../../workflows/containers";
import { createContainerContentsStoreState } from "../state";
import {
  findRootContainerState,
  findSystemContainerStateForRoot,
} from "../systemContainers/systemContainerLookup";
import { inspectStartupHydration } from "./startupHydration";

test("upgraded startup with fresh child-lane watermark forces child verification and persists system child role", async () => {
  const parent = await createParentProjection();
  const rootId = parent.projection.containerId;
  const organizationId = parent.projection.organizationId;
  const rootMetadataDocumentId = String(
    Reflect.get(parent.projection.path[0]?.state ?? {}, "metadataDocumentId"),
  );
  const childId = "00000000-0000-4000-8000-0000000000c1";
  const trashSlot = deriveOrganizationTrashSystemSlot(organizationId);

  await withTestExecSql("startup-child-verification-e2e", async (execSql) => {
    await defaultContainerContentsPersistence.ensureSchema(execSql);
    const createdChild = await buildMaterializedContainerCreatePlan({
      author: parent.author,
      containerId: childId,
      execSql,
      parentProjection: parent.projection,
      parentSecretKey: parent.secretKey,
      resolveProjectionUserKey: createParentProjectionUserKeyResolver(parent),
      signedAt: SIGNED_AT,
      systemSlot: trashSlot,
    });
    const childProjection = childContainerWriterProjectionFromCreatePlan({
      materializedPlan: createdChild,
      parentProjection: parent.projection,
    });
    const childMetadataDocumentId = createdChild.plan.metadataDocumentId;
    const listedChild = {
      createdAt: "2026-09-13T00:00:00.000Z",
      depth: 1,
      effectiveAccessLevel: "admin" as const,
      id: childId,
      metadataAccessEpoch: 1,
      metadataAccessStateHash: `${childId}-state-hash`,
      metadataDocumentId: childMetadataDocumentId,
      metadataReferencedPrincipals: [],
      metadataUpdateCount: 0,
      organizationId,
      parentId: rootId,
      systemSlot: trashSlot,
      updatedAt: "2026-09-13T00:00:00.000Z",
    };

    // Persist the root (already in verified_session_roots) AND an unchanged
    // remote system child whose verified_session_roots entry is missing.
    const rootDoc = await createContainerMetadataDocument(rootId);
    await defaultContainerContentsPersistence.saveContainer(
      execSql,
      {
        effectiveAccessLevel: "admin",
        icon: null,
        id: rootId,
        metadataDocumentId: rootMetadataDocumentId,
        name: "/",
        organizationId,
        parentId: null,
        systemSlot: null,
      },
      {
        accessEpoch: 1,
        accessStateHash: `${rootId}-state-hash`,
        contentKeyBundle: null,
        documentId: rootMetadataDocumentId,
        documentKekTargets: null,
        documentManifestBundle: null,
        id: rootId,
        lastCommitLsn: "1",
        metadataUpdates: bytesToBase64(exportAllUpdates(rootDoc)),
        snapshotEndVersion: "",
      },
    );
    await persistVerifiedSessionRole(
      execSql,
      { id: rootId, organizationId },
      {
        createSignerUserId: parent.userId,
        metadataDocumentId: rootMetadataDocumentId,
        parentId: null,
        rootContainerId: rootId,
        rootCreateManifestHash: "root-genesis",
        rootCreateSignerUserId: parent.userId,
        rootMetadataDocumentId,
        systemSlot: null,
      },
    );

    const childDoc = await createContainerMetadataDocument(childId);
    await defaultContainerContentsPersistence.saveContainer(
      execSql,
      {
        effectiveAccessLevel: "admin",
        icon: null,
        id: childId,
        metadataDocumentId: childMetadataDocumentId,
        name: "Trash",
        organizationId,
        parentId: rootId,
        systemSlot: trashSlot,
      },
      {
        accessEpoch: 1,
        accessStateHash: `${childId}-state-hash`,
        contentKeyBundle: null,
        documentId: childMetadataDocumentId,
        documentKekTargets: null,
        documentManifestBundle: null,
        id: childId,
        lastCommitLsn: "1",
        metadataUpdates: bytesToBase64(exportAllUpdates(childDoc)),
        snapshotEndVersion: "",
      },
    );

    // Save fresh (<15 min) check markers and watermarks on both root and child lanes.
    const watermarks = new ContainerSyncWatermarkRepository(execSql);
    await watermarks.markChecked(createContainerParentSyncLane(null));
    const childLane = createContainerParentSyncLane(rootId);
    await watermarks.saveWatermark(childLane, {
      id: childId,
      updatedAt: listedChild.updatedAt,
    });
    await watermarks.markChecked(childLane);

    let unwatermarkedChildListings = 0;
    const incidents: unknown[] = [];
    const errorLogs: string[] = [];
    const baseRuntime = createContainerContentsTestRuntime({
      apiClient: createMockApiClient({
        getContainerWriterProjection: async (id) =>
          id === childId ? childProjection : parent.projection,
        listContainerParentLanes: async ({ lanes }) => ({
          results: lanes.map((lane) => {
            if (lane.parentId === rootId && lane.watermark === null) {
              unwatermarkedChildListings += 1;
              return {
                laneId: lane.laneId,
                page: {
                  hasMore: false,
                  items: [listedChild],
                  nextWatermark: {
                    id: childId,
                    updatedAt: listedChild.updatedAt,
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
      containerId: rootId,
      defaultOrganizationId: organizationId,
      domainScope: createDomainScope(),
      execSql,
      logError: (message, error) =>
        errorLogs.push(`${message}: ${String(error)}`),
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
      util: {
        ...baseRuntime.util,
        reportSecurityIncident: async (error: unknown) => {
          incidents.push(error);
        },
      },
    };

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

    const rootState = findRootContainerState(state);
    expect(rootState?.container.id).toBe(rootId);
    expect(
      findSystemContainerStateForRoot(state, trashSlot, rootState),
    ).toBeNull();
    expect(sessionRootChildLaneNeedsVerification(state)).toBe(rootId);

    await inspectStartupHydration({ state });
    expect([...state.containerParentIdsNeedingHydration]).toEqual([rootId]);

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

    expect(incidents).toEqual([]);
    expect(errorLogs).toEqual([]);
    expect(unwatermarkedChildListings).toBe(1);
    expect(
      cachedDestinationRole(execSql, { id: childId, organizationId }),
    ).toBeDefined();
    expect(
      (await loadVerifiedSessionRoles(execSql)).map((row) => row.containerId),
    ).toEqual(expect.arrayContaining([rootId, childId]));
    expect(
      findSystemContainerStateForRoot(state, trashSlot, rootState)?.container
        .id,
    ).toBe(childId);
    expect(sessionRootChildLaneNeedsVerification(state)).toBeNull();
  });
});
