import { expect, test } from "bun:test";
import { createTestExecSql } from "@tearleads/test-utils";
import { eq } from "drizzle-orm";
import {
  clientSqlTables,
  containers,
  principalPolicyBundleReferences,
  principalPolicyBundles,
  principalPolicyCheckpoints,
  supersededContainerBindings,
  verifiedSessionRoots,
} from "../../data/sqlite/schema";
import { containerSyncWatermarks } from "../../data/sqlite/schema/containerSyncWatermarkSchema";
import { documentProjection } from "../../data/sqlite/schema/documentProjectionSchema";
import {
  documentHistoryCheckpoints,
  documents,
} from "../../data/sqlite/schema/documentRecordSchema";
import { getClientSQLitePersistenceRuntime } from "../../data/sqlite/sqlitePersistenceRuntime";
import { ensureSqlTables } from "../../data/sqlite/sqlTableSchema";
import {
  cachedDestinationRole,
  hydrateOfflineSessionRoles,
  isVerifiedSessionRootContainer,
  rememberDestinationRole,
} from "../container-contents/remoteHydration/destination/destinationRoleCache";
import {
  derivePurgeReplacementContainerId,
  derivePurgeReplacementDocumentId,
} from "./purgeReplacementIds";
import { clearRemoteSyncState } from "./remoteReset";

const STALE = "2026-08-01T00:00:00.000Z";
const TEST_REPLACEMENT_SECRET = new Uint8Array(32).fill(7);

test("remote reset rebinds only the purged organization to its replacement", async () => {
  const { close, execSql } = await createTestExecSql(
    "sync-remote-reset-organization-scope",
  );
  try {
    await ensureSqlTables(execSql, clientSqlTables);
    const { db } = getClientSQLitePersistenceRuntime(execSql);
    await db.insert(containers).values([
      {
        id: "old-root",
        organizationId: "org-old",
        parentId: null,
        metadataDocumentId: "old-metadata-id",
        systemSlot: "root",
        localCreatedAt: STALE,
        localUpdatedAt: STALE,
      },
      {
        id: "keep-root",
        organizationId: "org-keep",
        parentId: null,
        metadataDocumentId: "keep-metadata-id",
        systemSlot: "root",
        localCreatedAt: STALE,
        localUpdatedAt: STALE,
      },
      {
        id: "old-local",
        organizationId: "org-keep",
        parentId: "keep-root",
        metadataDocumentId: "colliding-metadata-id",
        localCreatedAt: STALE,
        localUpdatedAt: STALE,
      },
    ]);
    await db.insert(documents).values([
      {
        appKind: "documents",
        localId: "old-local",
        documentId: "shared-old-document-id",
        committedVersion: "seen-committed",
        updatedAt: STALE,
      },
      {
        appKind: "documents",
        localId: "keep-local",
        documentId: "keep-document-id",
        committedVersion: "seen-committed",
        updatedAt: STALE,
      },
      {
        appKind: "container-metadata",
        localId: "old-local",
        documentId: "colliding-metadata-id",
        updatedAt: STALE,
      },
    ]);
    await db.insert(documentProjection).values([
      {
        localId: "old-local",
        documentId: "shared-old-document-id",
        containerId: "old-root",
        updatedAt: STALE,
      },
      {
        localId: "keep-local",
        documentId: "keep-document-id",
        containerId: "keep-root",
        updatedAt: STALE,
      },
    ]);
    await db.insert(documentHistoryCheckpoints).values({
      appKind: "documents",
      localId: "keep-local",
      snapshot: "corrupt-unrelated-history",
      endVersionVector: "corrupt-unrelated-version",
      revision: "corrupt-unrelated-revision",
      updatedAt: STALE,
    });
    await db.insert(containerSyncWatermarks).values([
      {
        laneKind: "container_parent",
        laneId: "root",
        watermarkUpdatedAt: STALE,
        watermarkId: "old-root",
        updatedAt: STALE,
      },
      {
        laneKind: "container_parent",
        laneId: "parent:keep-root",
        watermarkUpdatedAt: STALE,
        watermarkId: "keep-root",
        updatedAt: STALE,
      },
    ]);

    await db.insert(verifiedSessionRoots).values([
      {
        containerId: "old-root",
        createSignerUserId: "user-1",
        organizationId: "org-old",
        parentId: null,
        rootContainerId: "old-root",
        rootCreateSignerUserId: "user-1",
        systemSlot: null,
      },
      {
        containerId: "keep-root",
        createSignerUserId: "user-1",
        organizationId: "org-keep",
        parentId: null,
        rootContainerId: "keep-root",
        rootCreateSignerUserId: "user-1",
        systemSlot: null,
      },
    ]);
    await hydrateOfflineSessionRoles(execSql);
    rememberDestinationRole(
      execSql,
      { id: "old-root", organizationId: "org-old" },
      {
        createSignerUserId: "user-1",
        metadataDocumentId: "old-metadata-id",
        parentId: null,
        rootContainerId: "old-root",
        rootCreateManifestHash: "old-root-genesis",
        rootCreateSignerUserId: "user-1",
        rootMetadataDocumentId: "old-metadata-id",
        systemSlot: null,
      },
    );
    rememberDestinationRole(
      execSql,
      { id: "keep-root", organizationId: "org-keep" },
      {
        createSignerUserId: "user-1",
        metadataDocumentId: "keep-metadata-id",
        parentId: null,
        rootContainerId: "keep-root",
        rootCreateManifestHash: "keep-root-genesis",
        rootCreateSignerUserId: "user-1",
        rootMetadataDocumentId: "keep-metadata-id",
        systemSlot: null,
      },
    );

    await clearRemoteSyncState(execSql, {
      organizationId: "org-old",
      replacement: {
        idDerivationSecret: TEST_REPLACEMENT_SECRET,
        organizationId: "org-new",
        rootContainerId: "new-root",
      },
    });

    const expectedRootId = await derivePurgeReplacementContainerId({
      organizationId: "org-new",
      previousId: "old-root",
      secret: TEST_REPLACEMENT_SECRET,
    });
    const expectedRecoveryDocumentId = await derivePurgeReplacementDocumentId({
      organizationId: "org-new",
      previousId: "shared-old-document-id",
      secret: TEST_REPLACEMENT_SECRET,
    });

    const [resetDocument] = await db
      .select()
      .from(documents)
      .where(eq(documents.localId, "old-local"));
    // The reset queues the whole history as unsent, so the record forgets
    // what it saw the old server document commit, and assigns a fresh
    // deterministic replacement document id.
    expect(resetDocument).toEqual(
      expect.objectContaining({
        committedVersion: null,
        documentId: null,
        recoveryDocumentId: expectedRecoveryDocumentId,
      }),
    );
    const [resetProjection] = await db
      .select()
      .from(documentProjection)
      .where(eq(documentProjection.localId, "old-local"));
    expect(resetProjection).toEqual(
      expect.objectContaining({
        containerId: expectedRootId,
        documentId: null,
        organizationId: "org-new",
      }),
    );
    const [keptDocument] = await db
      .select()
      .from(documents)
      .where(eq(documents.localId, "keep-local"));
    expect(keptDocument).toEqual(
      expect.objectContaining({
        committedVersion: "seen-committed",
        documentId: "keep-document-id",
        recoveryDocumentId: null,
      }),
    );
    const [collidingMetadata] = await db
      .select()
      .from(documents)
      .where(eq(documents.appKind, "container-metadata"));
    expect(collidingMetadata).toEqual(
      expect.objectContaining({
        documentId: "colliding-metadata-id",
        localId: "old-local",
        recoveryDocumentId: null,
      }),
    );
    expect(
      await db.select().from(containers).where(eq(containers.id, "old-root")),
    ).toEqual([]);
    const [resetContainer] = await db
      .select()
      .from(containers)
      .where(eq(containers.id, expectedRootId));
    expect(resetContainer).toEqual(
      expect.objectContaining({
        id: expectedRootId,
        organizationId: "org-new",
        parentId: "new-root",
        systemSlot: null,
      }),
    );
    expect(
      (
        await db.select().from(containers).where(eq(containers.id, "keep-root"))
      )[0],
    ).toEqual(
      expect.objectContaining({
        metadataDocumentId: "keep-metadata-id",
        organizationId: "org-keep",
        systemSlot: "root",
      }),
    );
    expect(await db.select().from(containerSyncWatermarks)).toEqual([
      expect.objectContaining({ laneId: "parent:keep-root" }),
    ]);
    // The purged organization can never bind its re-homed folders again.
    expect(
      await db
        .select({
          containerId: supersededContainerBindings.containerId,
          organizationId: supersededContainerBindings.organizationId,
        })
        .from(supersededContainerBindings),
    ).toEqual([{ containerId: "old-root", organizationId: "org-old" }]);
    expect(await db.select().from(verifiedSessionRoots)).toEqual([
      expect.objectContaining({
        containerId: "keep-root",
        organizationId: "org-keep",
      }),
    ]);
    expect(
      isVerifiedSessionRootContainer(
        execSql,
        { id: "old-root", organizationId: "org-old" },
        "user-1",
      ),
    ).toBe(false);
    expect(
      cachedDestinationRole(execSql, {
        id: "old-root",
        organizationId: "org-old",
      }),
    ).toBeUndefined();
    expect(
      isVerifiedSessionRootContainer(
        execSql,
        { id: "keep-root", organizationId: "org-keep" },
        "user-1",
      ),
    ).toBe(true);
    expect(
      cachedDestinationRole(execSql, {
        id: "keep-root",
        organizationId: "org-keep",
      }),
    ).toBeDefined();
    expect(await db.select().from(documentHistoryCheckpoints)).toEqual([
      expect.objectContaining({ localId: "keep-local" }),
    ]);
    await expect(
      clearRemoteSyncState(execSql, { organizationId: "org-keep" }),
    ).rejects.toThrow();
  } finally {
    close();
  }
});

test("remote reset clears the global root feed and only the purged organization's child feeds", async () => {
  const { close, execSql } = await createTestExecSql(
    "sync-remote-reset-cursor-feed-scope",
  );
  try {
    await ensureSqlTables(execSql, clientSqlTables);
    const { db } = getClientSQLitePersistenceRuntime(execSql);
    await db.insert(containers).values([
      {
        id: "old-root",
        organizationId: "org-old",
        parentId: null,
        metadataDocumentId: "old-metadata",
        systemSlot: "root",
        localCreatedAt: STALE,
        localUpdatedAt: STALE,
      },
      {
        id: "keep-root",
        organizationId: "org-keep",
        parentId: null,
        metadataDocumentId: "keep-metadata",
        systemSlot: "root",
        localCreatedAt: STALE,
        localUpdatedAt: STALE,
      },
    ]);
    const cursors = [
      ["container_parent", "root"],
      ["container_parent", "parent:old-root"],
      ["container_documents", "old-root"],
      ["container_restoration", "old-root"],
      ["container_parent", "parent:keep-root"],
      ["container_documents", "keep-root"],
      ["container_restoration", "keep-root"],
    ] as const;
    await db.insert(containerSyncWatermarks).values(
      cursors.map(([laneKind, laneId]) => ({
        checkedAt: STALE,
        laneKind,
        laneId,
        watermarkUpdatedAt: STALE,
        watermarkId: laneId,
        updatedAt: STALE,
      })),
    );

    const result = await clearRemoteSyncState(execSql, {
      organizationId: "org-old",
    });

    // One row per lane holds the cursor and its freshness marker.
    expect(result.clearedSyncCursorCount).toBe(4);
    expect(
      (await db.select().from(containerSyncWatermarks))
        .map((row) => row.laneId)
        .sort(),
    ).toEqual(["keep-root", "keep-root", "parent:keep-root"]);
  } finally {
    close();
  }
});

test("remote reset clears owned policy caches without read-model rows", async () => {
  const { close, execSql } = await createTestExecSql(
    "sync-remote-reset-owned-policy-scope",
  );
  try {
    await ensureSqlTables(execSql, clientSqlTables);
    const { db } = getClientSQLitePersistenceRuntime(execSql);
    const policyRow = (
      principalId: string,
      stateHash: string,
      isCurrent: boolean,
    ) => ({
      principalType: "group" as const,
      principalId,
      stateHash,
      isCurrent,
      currentStateJson: "{}",
      currentPayloadJson: "{}",
      currentProjectionJson: "[]",
      currentGrantsJson: "[]",
      currentMemberEnvelopesJson: "[]",
      previousStatesJson: "[]",
      updatedAt: STALE,
    });
    await db
      .insert(principalPolicyBundles)
      .values([
        policyRow("group-old", "old-head", true),
        policyRow("group-keep", "keep-head", true),
        policyRow("org-old", "collision-head", true),
        policyRow("group-old", "old-history", false),
        policyRow("group-keep", "keep-history", false),
        policyRow("org-old", "collision-history", false),
      ]);
    const refRow = (principalId: string, prefix: string) => ({
      principalType: "group" as const,
      principalId,
      version: 1,
      stateHash: `${prefix}-history`,
      keyEpoch: 1,
      keyFingerprint: `${prefix}-key`,
      bundleVersion: 2,
      bundleStateHash: `${prefix}-head`,
    });
    await db
      .insert(principalPolicyBundleReferences)
      .values([
        refRow("group-old", "old"),
        refRow("group-keep", "keep"),
        refRow("org-old", "collision"),
      ]);
    const checkpointRow = (
      principalId: string,
      organizationId: string,
      stateHash: string,
    ) => ({
      principalType: "group" as const,
      principalId,
      organizationId,
      version: 2,
      stateHash,
      updatedAt: STALE,
    });
    await db
      .insert(principalPolicyCheckpoints)
      .values([
        checkpointRow("group-old", "org-old", "old-head"),
        checkpointRow("group-keep", "org-keep", "keep-head"),
        checkpointRow("org-old", "org-keep", "collision-head"),
      ]);

    const result = await clearRemoteSyncState(execSql, {
      organizationId: "org-old",
    });

    expect(result.clearedPrincipalPolicyCount).toBe(1);
    // Every pin survives with its owner.
    expect(await db.select().from(principalPolicyCheckpoints)).toHaveLength(3);
    for (const [table, count] of [
      [principalPolicyBundles, 4],
      [principalPolicyBundleReferences, 2],
    ] as const) {
      const rows = await db.select().from(table);
      expect(rows).toHaveLength(count);
      expect(rows).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            principalId: "group-keep",
            principalType: "group",
          }),
          expect.objectContaining({
            principalId: "org-old",
            principalType: "group",
          }),
        ]),
      );
    }
  } finally {
    close();
  }
});
