import { expect, test } from "bun:test";
import { bytesToBase64 } from "@tearleads/encoding";
import { exportAllUpdates } from "@tearleads/loro";
import { createTestExecSql } from "@tearleads/test-utils";
import type {
  ListContainerParentLanesResponse,
  ListContainersResponse,
} from "@tearleads/validators/response";
import { QUEUED_UPDATES_SQL } from "../../../../test/helpers/data/queuedUpdateRows";
import { createSignedContainerDirectory } from "../../../../test/helpers/data/signedContainerDirectory";
import { containerContentsOrganizationHost } from "../../../../test/helpers/workflows/containerContentsOrganizationHost";
import { withPrincipalPolicies } from "../../../../test/helpers/workflows/principalPolicyServiceFixture";
import { createDomainScope } from "../../../data/shared/domainScope";
import { defaultContainerContentsPersistence } from "../containerPersistence";
import { insertTestPendingUpdate } from "../documentQueries/documentQueries.testFixtures";
import {
  createContainerMetadataDocument,
  writeContainerMetadataValue,
} from "../metadata/containerMetadataDocument";
import { listPendingWrites } from "../pendingWrites";
import {
  createRemoteContainerIngestor,
  hydrateRemoteContainers,
} from "../remoteHydration";
import type {
  ContainerState,
  RemoteContainerHydrationState,
} from "../remoteHydration/types";

const directory = await createSignedContainerDirectory([
  {
    id: "unlisted-parent",
    parentId: null,
    organizationId: "peer-organization",
    metadataDocumentId: "parent-metadata",
  },
  {
    id: "revoked",
    parentId: "unlisted-parent",
    organizationId: "peer-organization",
    metadataDocumentId: "metadata-revoked",
  },
]);

const T0 = "2026-01-01T00:00:00.000Z";
const T1 = "2026-01-01T00:00:01.000Z";

// These are ordinary shared folders under an unlisted parent. The metadata
// replacement cases exercise dormant records, not immutable verified root roles.
const T2 = "2026-01-01T00:00:02.000Z";
function remoteContainerItem(
  updatedAt: string,
): ListContainersResponse["items"][number] {
  return {
    createdAt: T0,
    depth: 1,
    effectiveAccessLevel: "write",
    id: "revoked",
    metadataAccessEpoch: 1,
    metadataAccessStateHash: "access-revoked",
    metadataDocumentId: "metadata-revoked",
    metadataUpdateCount: 0,
    metadataReferencedPrincipals: [],
    organizationId: "peer-organization",
    parentId: "unlisted-parent",
    updatedAt,
  };
}

function lanePage(
  overrides: Partial<ListContainersResponse>,
): ListContainersResponse {
  return {
    hasMore: false,
    items: [],
    nextWatermark: null,
    tombstones: [],
    ...overrides,
  };
}

test.each(["listing", "ingest"] as const)(
  "revoke and remote %s retain and re-attach through hydration",
  async (mode) => {
    const { close, execSql } = await createTestExecSql(
      "tombstone-metadata-hydration",
    );
    try {
      await defaultContainerContentsPersistence.ensureSchema(execSql);
      await listPendingWrites(execSql);
      // Scripted server: each hydration pass consumes the next root-lane page;
      // discovered child lanes always answer empty.
      const rootLanePages: ListContainersResponse[] = [];
      const state = {
        containersById: new Map<string, ContainerState>(),
        persistence: defaultContainerContentsPersistence,
        runtime: withPrincipalPolicies({
          organizations: containerContentsOrganizationHost,
          resolveTrustedUserIdentity: directory.resolveTrustedUserIdentity,
          adoptRootContainer: () => {},
          apiClient: {
            evictContainerWriterProjection: () => {},
            getContainerWriterProjection:
              directory.getContainerWriterProjection,
            async listContainerParentLanes(request: {
              lanes: ReadonlyArray<{ laneId: string; parentId: string | null }>;
            }): Promise<ListContainerParentLanesResponse> {
              return {
                results: request.lanes.map(({ laneId, parentId }) => ({
                  laneId,
                  page:
                    parentId === null
                      ? (rootLanePages.shift() ?? lanePage({}))
                      : lanePage({}),
                })),
              };
            },
          },
          auth: { isAuthenticated: true },
          infra: { dbStatus: "ready", execSql },
          state: { domainScope: createDomainScope(), online: true },
          util: { log: () => {} },
        }),
      } as unknown as RemoteContainerHydrationState;
      let primingRequests = 0;
      const host = {
        persistContainerState: async () => {
          throw new Error("update path must not run in this scenario");
        },
        requestDocumentPriming: () => {
          primingRequests += 1;
        },
        updateSnapshot: () => {},
      };
      const hydrate = () =>
        hydrateRemoteContainers({ host, parentIds: [null], state });

      // Pass 1: discovery inserts the container fresh.
      rootLanePages.push(lanePage({ items: [remoteContainerItem(T0)] }));
      await hydrate();
      expect(state.containersById.has("revoked")).toBe(true);

      // A local rename lands in the metadata document and queue.
      const authoredDoc = await createContainerMetadataDocument("revoked");
      writeContainerMetadataValue(authoredDoc, {
        icon: "folder-special",
        name: "Renamed",
      });
      const authoredSnapshot = bytesToBase64(exportAllUpdates(authoredDoc));
      await defaultContainerContentsPersistence.saveContainer(
        execSql,
        {
          effectiveAccessLevel: "write",
          icon: "folder-special",
          id: "revoked",
          metadataDocumentId: "metadata-revoked",
          name: "Renamed",
          organizationId: "peer-organization",
          parentId: "unlisted-parent",
        },
        {
          accessEpoch: 1,
          accessStateHash: "access-revoked",
          documentId: "metadata-revoked",
          id: "revoked",
          metadataUpdates: authoredSnapshot,
          snapshotEndVersion: "",
        },
        { localUpdatedAt: T1 },
      );
      const renamedLiveState = state.containersById.get("revoked");
      if (!renamedLiveState) throw new Error("Expected live renamed container");
      const renamedDurableState =
        await defaultContainerContentsPersistence.loadContainerMetadataState(
          execSql,
          "revoked",
        );
      if (!renamedDurableState) throw new Error("Expected durable rename");
      renamedLiveState.container = renamedDurableState.container;
      await insertTestPendingUpdate({
        appKind: "container-metadata",
        createdAt: T1,
        execSql,
        id: "rename-hydration",
        localId: "revoked",
        updateData: authoredSnapshot,
      });

      // Pass 2: the access_revoked tombstone cascades through the real
      // applyContainerTombstones path — container gone, metadata dormant.
      rootLanePages.push(
        lanePage({
          tombstones: [
            {
              containerId: "revoked",
              depth: 0,
              parentId: null,
              reason: "access_revoked",
              updatedAt: T2,
            },
          ],
        }),
      );
      const primingRequestsBeforeTombstone = primingRequests;
      await hydrate();
      expect(state.containersById.has("revoked")).toBe(false);
      expect(
        await defaultContainerContentsPersistence.containerExists(
          execSql,
          "revoked",
        ),
      ).toBe(false);
      // A live cascade may have orphaned documents; the pass must re-arm
      // document priming so their null-scoped passes run promptly.
      expect(primingRequests).toBeGreaterThan(primingRequestsBeforeTombstone);
      const dormantListed = await listPendingWrites(execSql);
      expect(dormantListed.some((item) => item.localId === "revoked")).toBe(
        false,
      );

      // Pass 3: access restored — the server lists the container again and the
      // real insert path re-attaches the dormant metadata. A group re-add does
      // not mutate the container itself, so its item keeps the pre-revocation
      // timestamp. Restoration observes the current fence before fetching proof.
      if (mode === "ingest") {
        await createRemoteContainerIngestor({ host, state })(
          remoteContainerItem(T1),
        );
      } else {
        rootLanePages.push(lanePage({ items: [remoteContainerItem(T1)] }));
        await hydrate();
      }
      const restoredState = state.containersById.get("revoked");
      expect(restoredState?.container.name).toBe("Renamed");
      expect(restoredState?.container.icon).toBe("folder-special");
      expect(restoredState?.record?.metadataUpdates).toBe(authoredSnapshot);
      const restoredListed = await listPendingWrites(execSql);
      expect(restoredListed.some((item) => item.localId === "revoked")).toBe(
        true,
      );
    } finally {
      await close();
    }
  },
);

test("an unsigned metadata replacement cannot purge the dormant scope", async () => {
  const { close, execSql } = await createTestExecSql(
    "tombstone-metadata-replaced",
  );
  try {
    await defaultContainerContentsPersistence.ensureSchema(execSql);
    await listPendingWrites(execSql);
    const rootLanePages: ListContainersResponse[] = [];
    const state = {
      containersById: new Map<string, ContainerState>(),
      persistence: defaultContainerContentsPersistence,
      runtime: withPrincipalPolicies({
        organizations: containerContentsOrganizationHost,
        resolveTrustedUserIdentity: directory.resolveTrustedUserIdentity,
        adoptRootContainer: () => {},
        apiClient: {
          evictContainerWriterProjection: () => {},
          getContainerWriterProjection: directory.getContainerWriterProjection,
          async listContainerParentLanes(request: {
            lanes: ReadonlyArray<{ laneId: string; parentId: string | null }>;
          }): Promise<ListContainerParentLanesResponse> {
            return {
              results: request.lanes.map(({ laneId, parentId }) => ({
                laneId,
                page:
                  parentId === null
                    ? (rootLanePages.shift() ?? lanePage({}))
                    : lanePage({}),
              })),
            };
          },
        },
        auth: { isAuthenticated: true },
        infra: { dbStatus: "ready", execSql },
        state: { domainScope: createDomainScope(), online: true },
        util: { log: () => {} },
      }),
    } as unknown as RemoteContainerHydrationState;
    const host = {
      persistContainerState: async () => {
        throw new Error("update path must not run in this scenario");
      },
      updateSnapshot: () => {},
    };
    const hydrate = () =>
      hydrateRemoteContainers({ host, parentIds: [null], state });

    rootLanePages.push(lanePage({ items: [remoteContainerItem(T0)] }));
    await hydrate();

    const authoredDoc = await createContainerMetadataDocument("revoked");
    writeContainerMetadataValue(authoredDoc, { icon: null, name: "Renamed" });
    const authoredSnapshot = bytesToBase64(exportAllUpdates(authoredDoc));
    await insertTestPendingUpdate({
      appKind: "container-metadata",
      createdAt: T1,
      execSql,
      id: "rename-replaced",
      localId: "revoked",
      updateData: authoredSnapshot,
    });

    rootLanePages.push(
      lanePage({
        tombstones: [
          {
            containerId: "revoked",
            depth: 0,
            parentId: null,
            reason: "access_revoked",
            updatedAt: "2026-01-01T00:00:02.000Z",
          },
        ],
      }),
    );
    await hydrate();

    // The listing claims a replacement; the signed container still binds the
    // original metadata identity, so retained edits must survive.
    rootLanePages.push(
      lanePage({
        items: [
          {
            ...remoteContainerItem("2026-01-01T00:00:03.000Z"),
            metadataDocumentId: "metadata-replaced",
          },
        ],
      }),
    );
    await hydrate();

    const restored = state.containersById.get("revoked");
    expect(restored?.container.name).not.toBe("Renamed");
    expect(restored?.record?.documentId).toBe("metadata-revoked");
    const pendingRows = await execSql(
      `SELECT COUNT(*) AS n FROM ${QUEUED_UPDATES_SQL}
       WHERE app_kind = 'container-metadata' AND local_id = ?`,
      ["revoked"],
    );
    expect(Number(Reflect.get(pendingRows[0] ?? {}, "n") ?? -1)).toBe(1);
    const listed = await listPendingWrites(execSql);
    expect(listed.some((item) => item.localId === "revoked")).toBe(true);
  } finally {
    await close();
  }
});

test("a never-bound dormant record re-attaches instead of purging", async () => {
  const { close, execSql } = await createTestExecSql(
    "tombstone-metadata-lost-create",
  );
  try {
    await defaultContainerContentsPersistence.ensureSchema(execSql);
    await listPendingWrites(execSql);
    const rootLanePages: ListContainersResponse[] = [];
    const state = {
      containersById: new Map<string, ContainerState>(),
      persistence: defaultContainerContentsPersistence,
      runtime: withPrincipalPolicies({
        organizations: containerContentsOrganizationHost,
        resolveTrustedUserIdentity: directory.resolveTrustedUserIdentity,
        adoptRootContainer: () => {},
        apiClient: {
          evictContainerWriterProjection: () => {},
          getContainerWriterProjection: directory.getContainerWriterProjection,
          async listContainerParentLanes(request: {
            lanes: ReadonlyArray<{ laneId: string; parentId: string | null }>;
          }): Promise<ListContainerParentLanesResponse> {
            return {
              results: request.lanes.map(({ laneId, parentId }) => ({
                laneId,
                page:
                  parentId === null
                    ? (rootLanePages.shift() ?? lanePage({}))
                    : lanePage({}),
              })),
            };
          },
        },
        // The lost-response create was this user's own.
        auth: { isAuthenticated: true, userId: "user-1" },
        infra: { dbStatus: "ready", execSql },
        state: { domainScope: createDomainScope(), online: true },
        util: { log: () => {} },
      }),
    } as unknown as RemoteContainerHydrationState;
    const host = {
      persistContainerState: async () => {
        throw new Error("update path must not run in this scenario");
      },
      updateSnapshot: () => {},
    };
    const hydrate = () =>
      hydrateRemoteContainers({ host, parentIds: [null], state });

    rootLanePages.push(lanePage({ items: [remoteContainerItem(T0)] }));
    await hydrate();

    const authoredDoc = await createContainerMetadataDocument("revoked");
    writeContainerMetadataValue(authoredDoc, { icon: null, name: "Renamed" });
    const authoredSnapshot = bytesToBase64(exportAllUpdates(authoredDoc));
    await defaultContainerContentsPersistence.saveContainer(
      execSql,
      {
        effectiveAccessLevel: "write",
        icon: null,
        id: "revoked",
        metadataDocumentId: "metadata-revoked",
        name: "Renamed",
        organizationId: "peer-organization",
        parentId: "unlisted-parent",
      },
      {
        accessEpoch: 1,
        accessStateHash: "access-revoked",
        documentId: "metadata-revoked",
        id: "revoked",
        metadataUpdates: authoredSnapshot,
        snapshotEndVersion: "",
      },
      { localUpdatedAt: T1 },
    );
    const neverBoundLiveState = state.containersById.get("revoked");
    if (!neverBoundLiveState) throw new Error("Expected live local container");
    const neverBoundDurableState =
      await defaultContainerContentsPersistence.loadContainerMetadataState(
        execSql,
        "revoked",
      );
    if (!neverBoundDurableState) throw new Error("Expected durable container");
    neverBoundLiveState.container = neverBoundDurableState.container;
    await insertTestPendingUpdate({
      appKind: "container-metadata",
      createdAt: T1,
      execSql,
      id: "rename-lost",
      localId: "revoked",
      updateData: authoredSnapshot,
    });
    // The lost-response shape: the metadata document was never adopted, so
    // the record has no remote binding.
    await execSql(
      `UPDATE documents SET document_id = NULL
       WHERE app_kind = 'container-metadata' AND local_id = ?`,
      ["revoked"],
    );

    rootLanePages.push(
      lanePage({
        tombstones: [
          {
            containerId: "revoked",
            depth: 0,
            parentId: null,
            reason: "access_revoked",
            updatedAt: "2026-01-01T00:00:02.000Z",
          },
        ],
      }),
    );
    await hydrate();
    expect(state.containersById.has("revoked")).toBe(false);
    const dormantProbe =
      await defaultContainerContentsPersistence.loadContainerMetadataRecord(
        execSql,
        "revoked",
      );
    expect(dormantProbe?.documentId ?? null).toBeNull();
    expect(dormantProbe?.metadataUpdates).toBeTruthy();

    rootLanePages.push(
      lanePage({ items: [remoteContainerItem("2026-01-01T00:00:03.000Z")] }),
    );
    await hydrate();

    // Never-bound dormant state re-attaches and adopts the server's id.
    const restored = state.containersById.get("revoked");
    expect(restored?.container.name).toBe("Renamed");
    expect(restored?.record?.documentId).toBe("metadata-revoked");
    const pendingRows = await execSql(
      `SELECT COUNT(*) AS n FROM ${QUEUED_UPDATES_SQL}
       WHERE app_kind = 'container-metadata' AND local_id = ?`,
      ["revoked"],
    );
    expect(Number(Reflect.get(pendingRows[0] ?? {}, "n") ?? -1)).toBe(1);
  } finally {
    await close();
  }
});
