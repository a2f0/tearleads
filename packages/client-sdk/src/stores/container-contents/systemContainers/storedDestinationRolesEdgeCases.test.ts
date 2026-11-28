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
import type { ExecSql } from "../../../data/sqlite/sqlSchema";
import { defaultContainerContentsPersistence } from "../../../workflows/container-contents/containerPersistence";
import { loadLocalContainerStates } from "../../../workflows/container-contents/localState";
import { createContainerMetadataDocument } from "../../../workflows/container-contents/metadata/containerMetadataDocument";
import { verifyRemoteContainerDestination } from "../../../workflows/container-contents/remoteHydration/destination/verifiedDestination";
import type { RemoteContainer } from "../../../workflows/container-contents/remoteHydration/types";
import { createContainerContentsStoreState } from "../state";
import {
  findRootContainerState,
  findSystemContainerStateForRoot,
} from "./systemContainerLookup";

const TRASH_SLOT = `sys_v1_${"t".repeat(43)}`;

function listedRootFromProjection(
  parent: Awaited<ReturnType<typeof createParentProjection>>,
): RemoteContainer {
  const metadataDocumentId = String(
    Reflect.get(parent.projection.path[0]?.state ?? {}, "metadataDocumentId"),
  );
  return {
    createdAt: "2026-09-13T00:00:00.000Z",
    effectiveAccessLevel: "admin",
    id: parent.projection.containerId,
    metadataAccessEpoch: 1,
    metadataAccessStateHash: `${parent.projection.containerId}-state-hash`,
    metadataDocumentId,
    metadataReferencedPrincipals: [],
    metadataUpdateCount: 0,
    organizationId: parent.projection.organizationId,
    parentId: null,
    systemSlot: null,
    updatedAt: "2026-09-13T00:00:00.000Z",
  };
}

test("upgraded install with empty verified_session_roots fails closed offline until first online verification", async () => {
  const parent = await createParentProjection();
  const listedRoot = listedRootFromProjection(parent);
  const rootId = listedRoot.id;
  const organizationId = listedRoot.organizationId;

  await withTestExecSql("verified-session-roots-upgrade", async (execSql) => {
    await defaultContainerContentsPersistence.ensureSchema(execSql);
    const rootDoc = await createContainerMetadataDocument(rootId);
    await defaultContainerContentsPersistence.saveContainer(
      execSql,
      {
        effectiveAccessLevel: "admin",
        icon: null,
        id: rootId,
        metadataDocumentId: listedRoot.metadataDocumentId,
        name: "/",
        organizationId,
        parentId: null,
        systemSlot: null,
      },
      {
        accessEpoch: 1,
        accessStateHash: `${rootId}-state-hash`,
        contentKeyBundle: null,
        documentId: listedRoot.metadataDocumentId,
        documentKekTargets: null,
        documentManifestBundle: null,
        id: rootId,
        lastCommitLsn: "1",
        metadataUpdates: bytesToBase64(exportAllUpdates(rootDoc)),
        snapshotEndVersion: "",
      },
    );
    const trashId = "upgraded-trash";
    const trashDoc = await createContainerMetadataDocument(trashId);
    await defaultContainerContentsPersistence.saveContainer(
      execSql,
      {
        effectiveAccessLevel: "admin",
        icon: null,
        id: trashId,
        metadataDocumentId: "upgraded-trash-meta",
        name: "Trash",
        organizationId,
        parentId: rootId,
        systemSlot: TRASH_SLOT,
      },
      {
        accessEpoch: 1,
        accessStateHash: `${trashId}-state-hash`,
        contentKeyBundle: null,
        documentId: "upgraded-trash-meta",
        documentKekTargets: null,
        documentManifestBundle: null,
        id: trashId,
        lastCommitLsn: "1",
        metadataUpdates: bytesToBase64(exportAllUpdates(trashDoc)),
        snapshotEndVersion: "",
      },
    );

    expect(await loadVerifiedSessionRoles(execSql)).toEqual([]);

    // Offline before first online verification: both lookups fail closed.
    const runtime = createContainerContentsTestRuntime({
      apiClient: createMockApiClient({
        getContainerWriterProjection: async () => parent.projection,
      }),
      containerId: rootId,
      domainScope: createDomainScope(),
      execSql,
      online: false,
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
    expect(findRootContainerState(state)).toBeNull();
    expect(findSystemContainerStateForRoot(state, TRASH_SLOT, null)).toBeNull();

    // First online verification persists the session user's root; offline cold starts now resolve.
    await verifyRemoteContainerDestination({
      heldBinding: null,
      remoteContainer: listedRoot,
      state,
    });
    expect(await loadVerifiedSessionRoles(execSql)).toHaveLength(1);
    expect(findRootContainerState(state)?.container.id).toBe(rootId);
  });
});

test("shared roots created by another user are not persisted, and cache I/O failures log without aborting", async () => {
  const parent = await createParentProjection();
  const listedRoot = listedRootFromProjection(parent);
  const rootId = listedRoot.id;
  const organizationId = listedRoot.organizationId;

  await withTestExecSql("verified-session-roots-errors", async (execSql) => {
    await defaultContainerContentsPersistence.ensureSchema(execSql);

    // Case 1: verifying a foreign-created shared root does NOT write verified_session_roots.
    const foreignViewerRuntime = createContainerContentsTestRuntime({
      apiClient: createMockApiClient({
        getContainerWriterProjection: async () => parent.projection,
      }),
      containerId: "other-root",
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
      rootContainerId: "other-root",
      userId: "different-session-user",
    });
    const foreignViewerState = createContainerContentsStoreState(
      foreignViewerRuntime,
      defaultContainerContentsPersistence,
    );
    const verifiedShared = await verifyRemoteContainerDestination({
      heldBinding: null,
      remoteContainer: listedRoot,
      state: foreignViewerState,
    });
    expect(verifiedShared?.id).toBe(rootId);
    expect(await loadVerifiedSessionRoles(execSql)).toEqual([]);

    // Case 2: best-effort persist failure logs and still returns the verified destination.
    const persistErrors: Array<{ cause: unknown; message: string | Error }> =
      [];
    const failPersistExecSql = (async (
      sql: string,
      bind?: Parameters<ExecSql>[1],
      options?: { rowMode?: "object" | "array" },
    ) => {
      if (sql.includes('insert into "verified_session_roots"')) {
        throw new Error("disk full on persist");
      }
      return execSql(sql, bind, options);
    }) as ExecSql;
    const persistFailRuntime = createContainerContentsTestRuntime({
      apiClient: createMockApiClient({
        getContainerWriterProjection: async () => parent.projection,
      }),
      containerId: rootId,
      domainScope: createDomainScope(),
      execSql: failPersistExecSql,
      logError: (message, cause) => persistErrors.push({ cause, message }),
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
    const persistFailState = createContainerContentsStoreState(
      persistFailRuntime,
      defaultContainerContentsPersistence,
    );
    const verifiedDespiteWriteFail = await verifyRemoteContainerDestination({
      heldBinding: null,
      remoteContainer: listedRoot,
      state: persistFailState,
    });
    expect(verifiedDespiteWriteFail?.id).toBe(rootId);
    expect(persistErrors).toEqual([
      expect.objectContaining({
        message: "Container contents: failed to persist verified session role",
      }),
    ]);

    // Case 3: offline role read failure in loadLocalContainerStates logs without aborting load.
    const loadErrors: Array<{ cause: unknown; message: string | Error }> = [];
    const failLoadExecSql = (async (
      sql: string,
      bind?: Parameters<ExecSql>[1],
      options?: { rowMode?: "object" | "array" },
    ) => {
      if (sql.includes('from "verified_session_roots"')) {
        throw new Error("transient read failure");
      }
      return execSql(sql, bind, options);
    }) as ExecSql;
    const loadFailRuntime = createContainerContentsTestRuntime({
      containerId: rootId,
      domainScope: createDomainScope(),
      execSql: failLoadExecSql,
      logError: (message, cause) => loadErrors.push({ cause, message }),
      online: false,
      organizationId,
      rootContainerId: rootId,
      userId: parent.userId,
    });
    const loaded = await loadLocalContainerStates({
      persistence: defaultContainerContentsPersistence,
      runtime: loadFailRuntime,
    });
    expect(Array.isArray(loaded)).toBe(true);
    expect(loadErrors).toEqual([
      expect.objectContaining({
        message:
          "Container contents: failed to load offline verified session roles",
      }),
    ]);
  });
});
