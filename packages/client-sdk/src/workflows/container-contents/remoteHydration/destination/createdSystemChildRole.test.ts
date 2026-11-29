import { expect, test } from "bun:test";
import { createTestExecSql } from "@tearleads/test-utils";
import { loadVerifiedSessionRoles } from "../../../../data/persistence/container-contents/verifiedSessionRootPersistence";
import { defaultContainerContentsPersistence } from "../../containerPersistence";
import { seedCreatedSystemChildRole } from "./createdSystemChildRole";
import {
  cachedDestinationRole,
  clearSessionRolesForOrganization,
  hydrateOfflineSessionRoles,
  isVerifiedSessionSystemContainer,
  rememberDestinationRole,
} from "./destinationRoleCache";

const ORG_ID = "org-1";
const ROOT_ID = "root-1";
const CHILD_ID = "trash-1";
const SLOT = `sys_v1_${"c".repeat(43)}`;

test("seedCreatedSystemChildRole seeds live and durable roles under a verified personal root", async () => {
  const db = await createTestExecSql("created-system-child-role-ok");
  try {
    await defaultContainerContentsPersistence.ensureSchema(db.execSql);
    rememberDestinationRole(
      db.execSql,
      { id: ROOT_ID, organizationId: ORG_ID },
      {
        createSignerUserId: "user-1",
        metadataDocumentId: "root-meta",
        parentId: null,
        rootContainerId: ROOT_ID,
        rootCreateManifestHash: "root-genesis",
        rootCreateSignerUserId: "user-1",
        rootMetadataDocumentId: "root-meta",
        systemSlot: null,
      },
    );

    await seedCreatedSystemChildRole({
      child: {
        containerId: CHILD_ID,
        metadataDocumentId: "trash-meta",
        organizationId: ORG_ID,
        parentContainerId: ROOT_ID,
        signerUserId: "user-1",
        systemSlot: SLOT,
      },
      execSql: db.execSql,
    });

    expect(
      cachedDestinationRole(db.execSql, {
        id: CHILD_ID,
        organizationId: ORG_ID,
      }),
    ).toMatchObject({
      createSignerUserId: "user-1",
      parentId: ROOT_ID,
      rootContainerId: ROOT_ID,
      rootCreateSignerUserId: "user-1",
      systemSlot: SLOT,
    });
    const rows = await loadVerifiedSessionRoles(db.execSql);
    expect(rows).toEqual([
      {
        containerId: CHILD_ID,
        createSignerUserId: "user-1",
        organizationId: ORG_ID,
        parentId: ROOT_ID,
        rootContainerId: ROOT_ID,
        rootCreateSignerUserId: "user-1",
        systemSlot: SLOT,
      },
    ]);

    // Cold-start simulation on a fresh connection wrapper backed by the same DB.
    const coldExecSql = ((
      sql: string,
      bind?: Parameters<typeof db.execSql>[1],
      options?: Parameters<typeof db.execSql>[2],
    ) => db.execSql(sql, bind, options)) as typeof db.execSql;
    await hydrateOfflineSessionRoles(coldExecSql);
    expect(
      isVerifiedSessionSystemContainer(
        coldExecSql,
        { id: CHILD_ID, organizationId: ORG_ID },
        { expectedRootId: ROOT_ID, expectedSlot: SLOT, userId: "user-1" },
      ),
    ).toBe(true);
  } finally {
    db.close();
  }
});

test("seedCreatedSystemChildRole skips unverified or foreign-created parents and honors reset epochs", async () => {
  const db = await createTestExecSql("created-system-child-role-skip");
  try {
    await defaultContainerContentsPersistence.ensureSchema(db.execSql);

    // Unverified parent -> nothing cached or persisted.
    await seedCreatedSystemChildRole({
      child: {
        containerId: CHILD_ID,
        metadataDocumentId: "trash-meta",
        organizationId: ORG_ID,
        parentContainerId: ROOT_ID,
        signerUserId: "user-1",
        systemSlot: SLOT,
      },
      execSql: db.execSql,
    });
    expect(await loadVerifiedSessionRoles(db.execSql)).toEqual([]);

    // Foreign-created parent -> nothing cached or persisted.
    rememberDestinationRole(
      db.execSql,
      { id: ROOT_ID, organizationId: ORG_ID },
      {
        createSignerUserId: "other-user",
        metadataDocumentId: "root-meta",
        parentId: null,
        rootContainerId: ROOT_ID,
        rootCreateManifestHash: "root-genesis",
        rootCreateSignerUserId: "other-user",
        rootMetadataDocumentId: "root-meta",
        systemSlot: null,
      },
    );
    await seedCreatedSystemChildRole({
      child: {
        containerId: CHILD_ID,
        metadataDocumentId: "trash-meta",
        organizationId: ORG_ID,
        parentContainerId: ROOT_ID,
        signerUserId: "user-1",
        systemSlot: SLOT,
      },
      execSql: db.execSql,
    });
    expect(await loadVerifiedSessionRoles(db.execSql)).toEqual([]);

    // Non-epoch-1 or manifest-hash mismatch skips seeding.
    clearSessionRolesForOrganization(db.execSql, ORG_ID);
    rememberDestinationRole(
      db.execSql,
      { id: ROOT_ID, organizationId: ORG_ID },
      {
        createSignerUserId: "user-1",
        metadataDocumentId: "root-meta",
        parentId: null,
        rootContainerId: ROOT_ID,
        rootCreateManifestHash: "root-genesis",
        rootCreateSignerUserId: "user-1",
        rootMetadataDocumentId: "root-meta",
        systemSlot: null,
      },
    );
    await seedCreatedSystemChildRole({
      child: {
        acknowledgedManifestHash: "hash-a",
        containerId: CHILD_ID,
        epoch: 2,
        manifestHash: "hash-a",
        metadataDocumentId: "trash-meta",
        organizationId: ORG_ID,
        parentContainerId: ROOT_ID,
        signerUserId: "user-1",
        systemSlot: SLOT,
      },
      execSql: db.execSql,
    });
    await seedCreatedSystemChildRole({
      child: {
        acknowledgedManifestHash: "hash-other",
        containerId: CHILD_ID,
        epoch: 1,
        manifestHash: "hash-a",
        metadataDocumentId: "trash-meta",
        organizationId: ORG_ID,
        parentContainerId: ROOT_ID,
        signerUserId: "user-1",
        systemSlot: SLOT,
      },
      execSql: db.execSql,
    });
    expect(await loadVerifiedSessionRoles(db.execSql)).toEqual([]);

    // Non-current caller skips persistence.
    await seedCreatedSystemChildRole({
      child: {
        containerId: CHILD_ID,
        metadataDocumentId: "trash-meta",
        organizationId: ORG_ID,
        parentContainerId: ROOT_ID,
        signerUserId: "user-1",
        systemSlot: SLOT,
      },
      execSql: db.execSql,
      isCurrent: () => false,
    });
    expect(await loadVerifiedSessionRoles(db.execSql)).toEqual([]);

    // Concurrent org reset epoch mid-write fences durable persistence so stale
    // writes never resurrect purged roles.
    let resetTriggered = false;
    const racingExecSql = ((
      sql: string,
      bind?: Parameters<typeof db.execSql>[1],
      options?: Parameters<typeof db.execSql>[2],
    ) => {
      if (!resetTriggered && sql.includes("verified_session_roots")) {
        resetTriggered = true;
        clearSessionRolesForOrganization(racingExecSql, ORG_ID);
      }
      return db.execSql(sql, bind, options);
    }) as typeof db.execSql;
    rememberDestinationRole(
      racingExecSql,
      { id: ROOT_ID, organizationId: ORG_ID },
      {
        createSignerUserId: "user-1",
        metadataDocumentId: "root-meta",
        parentId: null,
        rootContainerId: ROOT_ID,
        rootCreateManifestHash: "root-genesis",
        rootCreateSignerUserId: "user-1",
        rootMetadataDocumentId: "root-meta",
        systemSlot: null,
      },
    );
    await seedCreatedSystemChildRole({
      child: {
        containerId: CHILD_ID,
        metadataDocumentId: "trash-meta",
        organizationId: ORG_ID,
        parentContainerId: ROOT_ID,
        signerUserId: "user-1",
        systemSlot: SLOT,
      },
      execSql: racingExecSql,
    });
    expect(
      isVerifiedSessionSystemContainer(
        racingExecSql,
        { id: CHILD_ID, organizationId: ORG_ID },
        { expectedRootId: ROOT_ID, expectedSlot: SLOT, userId: "user-1" },
      ),
    ).toBe(false);
  } finally {
    db.close();
  }
});
