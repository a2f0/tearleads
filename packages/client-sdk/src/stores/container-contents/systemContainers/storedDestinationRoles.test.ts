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
import {
  cachedDestinationRole,
  captureSessionRoleResetEpoch,
  hydrateOfflineSessionRoles,
  isVerifiedSessionRootContainer,
  persistVerifiedSessionRole,
} from "../../../workflows/container-contents/remoteHydration/destination/destinationRoleCache";
import { verifyRemoteContainerDestination } from "../../../workflows/container-contents/remoteHydration/destination/verifiedDestination";
import type { RemoteContainer } from "../../../workflows/container-contents/remoteHydration/types";
import { clearRemoteSyncState } from "../../../workflows/sync/remoteReset";
import { createContainerContentsStoreState } from "../state";
import {
  findRootContainerState,
  findSystemContainerStateForRoot,
} from "./systemContainerLookup";

test("real destination verification persists verified_session_roots for offline cold starts without bypassing online re-verification", async () => {
  const parent = await createParentProjection();
  const rootId = parent.projection.containerId;
  const organizationId = parent.projection.organizationId;
  const metadataDocumentId = String(
    Reflect.get(parent.projection.path[0]?.state ?? {}, "metadataDocumentId"),
  );

  await withTestExecSql(
    "verified-session-roots-cold-start",
    async (execSql) => {
      await defaultContainerContentsPersistence.ensureSchema(execSql);
      let projectionReads = 0;
      const listedRoot: RemoteContainer = {
        createdAt: "2026-09-13T00:00:00.000Z",
        effectiveAccessLevel: "admin",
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

      const onlineRuntime = createContainerContentsTestRuntime({
        apiClient: createMockApiClient({
          getContainerWriterProjection: async () => {
            projectionReads += 1;
            return parent.projection;
          },
        }),
        containerId: rootId,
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
      const onlineState = createContainerContentsStoreState(
        onlineRuntime,
        defaultContainerContentsPersistence,
      );

      const verified = await verifyRemoteContainerDestination({
        heldBinding: null,
        remoteContainer: listedRoot,
        state: onlineState,
      });
      expect(verified?.id).toBe(rootId);
      expect(projectionReads).toBe(1);

      // Durable row is stored in verified_session_roots (not the evictable citation cache).
      const durableRows = await loadVerifiedSessionRoles(execSql);
      expect(durableRows).toEqual([
        {
          containerId: rootId,
          createSignerUserId: parent.userId,
          organizationId,
          parentId: null,
          rootContainerId: rootId,
          rootCreateSignerUserId: parent.userId,
          systemSlot: null,
        },
      ]);

      // Persist the remote root container row so cold start loads it from SQLite.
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

      // Simulate a full cold restart using a fresh ExecSql wrapper over the same
      // SQLite database so both in-memory WeakMaps start completely empty.
      const coldExecSql = ((
        sql: string,
        bind?: Parameters<ExecSql>[1],
        options?: { rowMode?: "object" | "array" },
      ) => execSql(sql, bind, options)) as ExecSql;
      const coldOwnRuntime = createContainerContentsTestRuntime({
        apiClient: createMockApiClient({
          getContainerWriterProjection: async () => {
            projectionReads += 1;
            return parent.projection;
          },
        }),
        containerId: rootId,
        domainScope: createDomainScope(),
        execSql: coldExecSql,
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
        runtime: coldOwnRuntime,
      });

      // Cold start populates ONLY the offline lookup cache, NOT destinationRoleCache.
      expect(
        cachedDestinationRole(coldExecSql, { id: rootId, organizationId }),
      ).toBeUndefined();

      // Returning user offline with NO pre-login root: own verified root is usable!
      const coldOwnState = createContainerContentsStoreState(
        coldOwnRuntime,
        defaultContainerContentsPersistence,
      );
      for (const entry of loaded) {
        coldOwnState.containersById.set(entry.container.id, entry);
      }
      expect(findRootContainerState(coldOwnState)?.container.id).toBe(rootId);

      // Another user signing in with an unsigned login naming this root is REFUSED offline!
      const foreignUserRuntime = createContainerContentsTestRuntime({
        containerId: rootId,
        domainScope: createDomainScope(),
        execSql: coldExecSql,
        online: false,
        organizationId,
        rootContainerId: rootId,
        userId: "other-user",
      });
      const foreignUserState = createContainerContentsStoreState(
        foreignUserRuntime,
        defaultContainerContentsPersistence,
      );
      for (const entry of loaded) {
        foreignUserState.containersById.set(entry.container.id, entry);
      }
      expect(findRootContainerState(foreignUserState)).toBeNull();

      // Metadata roots and ordinary folders are NEVER persisted to verified_session_roots.
      await persistVerifiedSessionRole(
        execSql,
        { id: "metadata-root", organizationId },
        {
          createSignerUserId: parent.userId,
          metadataDocumentId: "metadata-root-doc",
          parentId: null,
          rootContainerId: "metadata-root",
          rootCreateManifestHash: "metadata-root-genesis",
          rootCreateSignerUserId: parent.userId,
          rootMetadataDocumentId: "metadata-root-doc",
          systemSlot: `sys_v1_${"m".repeat(43)}`,
        },
      );
      await persistVerifiedSessionRole(
        execSql,
        { id: "ordinary-folder", organizationId },
        {
          createSignerUserId: parent.userId,
          metadataDocumentId: "ordinary-folder-doc",
          rootContainerId: rootId,
          rootCreateManifestHash: "root-genesis",
          rootCreateSignerUserId: parent.userId,
          rootMetadataDocumentId: metadataDocumentId,
          systemSlot: null,
        },
      );
      expect(await loadVerifiedSessionRoles(execSql)).toHaveLength(1);

      // A verified direct system child persists durably and resolves offline even
      // when the root row itself is absent from the store.
      const systemSlot = `sys_v1_${"t".repeat(43)}`;
      const systemId = "system-trash-id";
      await persistVerifiedSessionRole(
        execSql,
        { id: systemId, organizationId },
        {
          createSignerUserId: parent.userId,
          metadataDocumentId: "system-trash-meta",
          parentId: rootId,
          rootContainerId: rootId,
          rootCreateManifestHash: "root-genesis",
          rootCreateSignerUserId: parent.userId,
          rootMetadataDocumentId: metadataDocumentId,
          systemSlot,
        },
      );
      const sysDoc = await createContainerMetadataDocument(systemId);
      await defaultContainerContentsPersistence.saveContainer(
        execSql,
        {
          effectiveAccessLevel: "admin",
          icon: null,
          id: systemId,
          metadataDocumentId: "system-trash-meta",
          name: "Trash",
          organizationId,
          parentId: rootId,
          systemSlot,
        },
        {
          accessEpoch: 1,
          accessStateHash: `${systemId}-state-hash`,
          contentKeyBundle: null,
          documentId: "system-trash-meta",
          documentKekTargets: null,
          documentManifestBundle: null,
          id: systemId,
          lastCommitLsn: "1",
          metadataUpdates: bytesToBase64(exportAllUpdates(sysDoc)),
          snapshotEndVersion: "",
        },
      );
      const coldSystemExecSql = ((
        sql: string,
        bind?: Parameters<ExecSql>[1],
        options?: { rowMode?: "object" | "array" },
      ) => execSql(sql, bind, options)) as ExecSql;
      const coldSystemRuntime = createContainerContentsTestRuntime({
        containerId: rootId,
        domainScope: createDomainScope(),
        execSql: coldSystemExecSql,
        online: false,
        organizationId,
        rootContainerId: rootId,
        userId: parent.userId,
      });
      const loadedWithSystem = await loadLocalContainerStates({
        persistence: defaultContainerContentsPersistence,
        runtime: coldSystemRuntime,
      });
      const coldSystemState = createContainerContentsStoreState(
        coldSystemRuntime,
        defaultContainerContentsPersistence,
      );
      for (const entry of loadedWithSystem) {
        if (entry.container.id !== rootId) {
          coldSystemState.containersById.set(entry.container.id, entry);
        }
      }
      expect(
        findSystemContainerStateForRoot(coldSystemState, systemSlot, null)
          ?.container.id,
      ).toBe(systemId);

      // Going back online after cold start MUST still run full online verification
      // (never reusing the offline-only cache in resolveDestinationRole).
      const reVerified = await verifyRemoteContainerDestination({
        heldBinding: null,
        remoteContainer: listedRoot,
        state: coldOwnState,
      });
      expect(reVerified?.id).toBe(rootId);
      expect(projectionReads).toBe(2);

      // A remote reset landing mid-verifyRemoteContainerDestination must neither
      // remember the role in memory nor persist it to verified_session_roots.
      let releaseProjection = () => {};
      const projectionBlocked = new Promise<void>((resolve) => {
        releaseProjection = resolve;
      });
      let projectionStarted = () => {};
      const waitForProjection = new Promise<void>((resolve) => {
        projectionStarted = resolve;
      });
      const resetRaceExecSql = ((
        sql: string,
        bind?: Parameters<ExecSql>[1],
        options?: { rowMode?: "object" | "array" },
      ) => execSql(sql, bind, options)) as ExecSql;
      const resetRaceRuntime = createContainerContentsTestRuntime({
        apiClient: createMockApiClient({
          getContainerWriterProjection: async () => {
            projectionStarted();
            await projectionBlocked;
            return parent.projection;
          },
        }),
        containerId: rootId,
        domainScope: createDomainScope(),
        execSql: resetRaceExecSql,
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
      const resetRaceState = createContainerContentsStoreState(
        resetRaceRuntime,
        defaultContainerContentsPersistence,
      );
      const pendingVerify = verifyRemoteContainerDestination({
        heldBinding: null,
        remoteContainer: listedRoot,
        state: resetRaceState,
      });
      await waitForProjection;
      await clearRemoteSyncState(resetRaceExecSql, { organizationId });
      releaseProjection();
      await pendingVerify;
      expect(
        cachedDestinationRole(resetRaceExecSql, { id: rootId, organizationId }),
      ).toBeUndefined();
      expect(await loadVerifiedSessionRoles(resetRaceExecSql)).toEqual([]);
    },
  );
});

function rootRole(rootId: string, signer: string) {
  return {
    createSignerUserId: signer,
    metadataDocumentId: `meta-${rootId}`,
    parentId: null,
    rootContainerId: rootId,
    rootCreateManifestHash: `genesis-${rootId}`,
    rootCreateSignerUserId: signer,
    rootMetadataDocumentId: `meta-${rootId}`,
    systemSlot: null,
  };
}

test("offline session role cache merges concurrent writes, fences remote resets, and overwrites stale rows", async () => {
  await withTestExecSql(
    "verified-session-roots-concurrency",
    async (execSql) => {
      await defaultContainerContentsPersistence.ensureSchema(execSql);
      const orgId = "org-race";
      const oldRootId = "root-old";
      const newRootId = "root-new";

      // Fresh verification overwrites any older row for the same container.
      await persistVerifiedSessionRole(
        execSql,
        { id: oldRootId, organizationId: orgId },
        rootRole(oldRootId, "stale-founder"),
      );
      await persistVerifiedSessionRole(
        execSql,
        { id: oldRootId, organizationId: orgId },
        rootRole(oldRootId, "verified-owner"),
      );
      expect(await loadVerifiedSessionRoles(execSql)).toEqual([
        expect.objectContaining({
          containerId: oldRootId,
          createSignerUserId: "verified-owner",
          rootCreateSignerUserId: "verified-owner",
        }),
      ]);

      // Concurrent hydration + persistVerifiedSessionRole must merge rather than clobber.
      let releaseRead = () => {};
      const readBlocked = new Promise<void>((resolve) => {
        releaseRead = resolve;
      });
      let readStarted = () => {};
      const waitForRead = new Promise<void>((resolve) => {
        readStarted = resolve;
      });
      let intercepted = false;
      const coldExecSql = (async (
        sql: string,
        bind?: Parameters<ExecSql>[1],
        options?: { rowMode?: "object" | "array" },
      ) => {
        if (!intercepted && sql.includes('from "verified_session_roots"')) {
          intercepted = true;
          readStarted();
          await readBlocked;
        }
        return execSql(sql, bind, options);
      }) as ExecSql;

      const hydration = hydrateOfflineSessionRoles(coldExecSql);
      await waitForRead;
      const persisted = await persistVerifiedSessionRole(
        coldExecSql,
        { id: newRootId, organizationId: orgId },
        rootRole(newRootId, "verified-owner"),
      );
      expect(persisted).toBe(true);
      releaseRead();
      await hydration;

      expect(
        isVerifiedSessionRootContainer(
          coldExecSql,
          { id: newRootId, organizationId: orgId },
          "verified-owner",
        ),
      ).toBe(true);
      expect(
        isVerifiedSessionRootContainer(
          coldExecSql,
          { id: oldRootId, organizationId: orgId },
          "verified-owner",
        ),
      ).toBe(true);

      // In-flight verification captured before a remote reset must NOT resurrect rows.
      const epochBeforeReset = captureSessionRoleResetEpoch(coldExecSql, orgId);
      await clearRemoteSyncState(coldExecSql, { organizationId: orgId });
      expect(await loadVerifiedSessionRoles(coldExecSql)).toEqual([]);
      const resurrected = await persistVerifiedSessionRole(
        coldExecSql,
        { id: newRootId, organizationId: orgId },
        rootRole(newRootId, "verified-owner"),
        epochBeforeReset,
      );
      expect(resurrected).toBe(false);
      expect(await loadVerifiedSessionRoles(coldExecSql)).toEqual([]);
      expect(
        isVerifiedSessionRootContainer(
          coldExecSql,
          { id: newRootId, organizationId: orgId },
          "verified-owner",
        ),
      ).toBe(false);
    },
  );
});
