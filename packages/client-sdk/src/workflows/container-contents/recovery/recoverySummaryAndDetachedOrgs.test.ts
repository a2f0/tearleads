import { expect, test } from "bun:test";
import { createTestExecSql } from "@tearleads/test-utils";
import { countingExecSql } from "../../../../test/helpers/data/statementCounting";
import { LocalSyncNoticeRepository } from "../../../data/persistence/container-contents/localSyncNoticePersistence";
import { sqlDocumentsPersistence } from "../../../data/persistence/documents/documentsPersistence";
import { LOCAL_INTENT_LANES } from "../../../data/sqlite/schema";
import { defaultContainerContentsPersistence } from "../containerPersistence";
import { createContainerDocumentQueriesFromRuntime } from "../documentQueries";
import {
  createNoteDoc,
  createPersistedDocument,
} from "../search/searchDocuments.testFixtures";

const T0 = "2026-12-05T00:00:00.000Z";

async function seedOrphanDoc(input: {
  body: string;
  documentId: string | null;
  execSql: Awaited<ReturnType<typeof createTestExecSql>>["execSql"];
  localId: string;
  organizationId: string | null;
  title: string;
}) {
  const doc = await createNoteDoc({ body: input.body, title: input.title });
  await createPersistedDocument({
    containerId: "temp-container",
    doc,
    documentId: input.documentId,
    execSql: input.execSql,
    localId: input.localId,
    projectSearch: false,
    title: input.title,
    updatedAt: T0,
  });
  await input.execSql(
    `UPDATE document_projection SET container_id = NULL, organization_id = ? WHERE local_id = ?`,
    [input.organizationId, input.localId],
  );
  doc.free();
}

test("RecoverySummary and recovery queries surface detached organizations and notices without leaking other accessible orgs", async () => {
  const { close, execSql } = await createTestExecSql(
    "recovery-summary-detached-orgs",
  );
  try {
    await defaultContainerContentsPersistence.ensureSchema(execSql);
    await sqlDocumentsPersistence.ensureSchema(execSql);
    const queries = createContainerDocumentQueriesFromRuntime({
      infra: { execSql },
    });

    // 1. Active org orphan
    await seedOrphanDoc({
      body: "Active body",
      documentId: "remote-active",
      execSql,
      localId: "local-active-orphan",
      organizationId: "org-active",
      title: "Active orphan",
    });
    // 2. Unattributed device-first orphan
    await seedOrphanDoc({
      body: "Local body",
      documentId: null,
      execSql,
      localId: "local-unattributed-orphan",
      organizationId: null,
      title: "Device orphan",
    });
    // 3. Another accessible org orphan (should stay hidden while viewing org-active)
    await seedOrphanDoc({
      body: "Sibling body",
      documentId: "remote-sibling",
      execSql,
      localId: "local-sibling-orphan",
      organizationId: "org-sibling",
      title: "Sibling org orphan",
    });
    // 4. Detached (revoked) org orphan (should surface when accessibleOrganizationIds omits org-revoked)
    await seedOrphanDoc({
      body: "Revoked body",
      documentId: "remote-revoked",
      execSql,
      localId: "local-revoked-orphan",
      organizationId: "org-revoked",
      title: "Revoked org orphan",
    });
    // 5. Detached org retained folder metadata
    await execSql(
      `INSERT INTO dormant_container_metadata (container_id, organization_id, retained_at)
       VALUES ('folder-revoked', 'org-revoked', ?)`,
      [T0],
    );
    await execSql(
      `INSERT INTO dormant_container_metadata (container_id, organization_id, retained_at)
       VALUES ('folder-sibling', 'org-sibling', ?)`,
      [T0],
    );
    // 6. Detached org local folder move pointing at missing parent
    await defaultContainerContentsPersistence.saveContainer(
      execSql,
      {
        effectiveAccessLevel: "admin",
        icon: null,
        id: "folder-move-revoked",
        metadataDocumentId: null,
        name: "Detached Moved Folder",
        organizationId: "org-revoked",
        parentId: "missing-parent",
      },
      null,
      { localUpdatedAt: T0 },
    );
    await execSql(
      `INSERT INTO local_intents (
         id, lane, subject_id, intent_type, target_container_id,
         source_container_id, sync_status, created_at, updated_at
       ) VALUES ('move-revoked', ?, 'folder-move-revoked', 'container.move', 'missing-parent', 'root', 'blocked', ?, ?)`,
      [LOCAL_INTENT_LANES.containerMove, T0, T0],
    );
    // 7. Device-local sync notices: active, sibling accessible (hidden!), and detached org
    const notices = new LocalSyncNoticeRepository(execSql);
    const activeNotice = await notices.recordNotice({
      kind: "container_move_reverted",
      message: "Folder move reverted: depth exceeded",
      objectId: "folder-1",
      organizationId: "org-active",
      refusalCode: "path_too_deep",
    });
    const siblingNotice = await notices.recordNotice({
      kind: "container_move_reverted",
      message: "Sibling org folder move reverted",
      objectId: "folder-sibling-notice",
      organizationId: "org-sibling",
      refusalCode: "path_too_deep",
    });
    const detachedNotice = await notices.recordNotice({
      kind: "container_move_reverted",
      message: "Detached org folder move reverted",
      objectId: "folder-revoked-notice",
      organizationId: "org-revoked",
      refusalCode: "carried_rekey_limit_reached",
    });

    const accessibleOrganizationIds = ["org-active", "org-sibling"];
    const summary = await queries.getRecoverySummary({
      accessibleOrganizationIds,
      currentOrganizationId: "org-active",
    });
    expect(summary).toEqual({
      activeOrgItemCount: 3,
      detachedOrgItemCount: 4,
      noticeCount: 2,
      orphanedDocumentCount: 3,
      pendingFolderMoveCount: 1,
      retainedFolderCount: 1,
      totalCount: 7,
    });

    // One statement per refresh (was four), whichever arms the scope keeps.
    const counted = countingExecSql(execSql);
    const countedQueries = createContainerDocumentQueriesFromRuntime({
      infra: { execSql: counted.execSql },
    });
    const scopes = [
      {
        expected: summary,
        scope: {
          accessibleOrganizationIds,
          currentOrganizationId: "org-active",
        },
      },
      {
        // No active organization: detached and unattributed state only.
        expected: {
          activeOrgItemCount: 1,
          detachedOrgItemCount: 4,
          noticeCount: 1,
          orphanedDocumentCount: 2,
          pendingFolderMoveCount: 1,
          retainedFolderCount: 1,
          totalCount: 5,
        },
        scope: { accessibleOrganizationIds, currentOrganizationId: null },
      },
      {
        // No organization at all: the folder arms drop out of the statement.
        expected: {
          activeOrgItemCount: 1,
          detachedOrgItemCount: 0,
          noticeCount: 0,
          orphanedDocumentCount: 1,
          pendingFolderMoveCount: 0,
          retainedFolderCount: 0,
          totalCount: 1,
        },
        scope: { currentOrganizationId: null },
      },
    ];
    // The first call through a new handle also ensures the schema.
    await countedQueries.getRecoverySummary({ currentOrganizationId: null });
    const summaryStatements = async (
      scope: Parameters<typeof countedQueries.getRecoverySummary>[0],
      expected: unknown,
    ) => {
      let counts: unknown;
      const statements = await counted.count(async () => {
        counts = await countedQueries.getRecoverySummary(scope);
      });
      expect(counts).toEqual(expected);
      return statements;
    };
    for (const { expected, scope } of scopes)
      expect(await summaryStatements(scope, expected)).toBe(1);
    // Every arm binds the accessible organizations. Past the bind budget the
    // arms are read one by one, with the same counts.
    const manyOrganizations = [
      ...accessibleOrganizationIds,
      ...Array.from({ length: 300 }, (_, index) => `org-other-${index}`),
    ];
    expect(
      await summaryStatements(
        {
          accessibleOrganizationIds: manyOrganizations,
          currentOrganizationId: "org-active",
        },
        summary,
      ),
    ).toBe(4);

    const itemWindow = await queries.listContainerItemWindow({
      accessibleOrganizationIds,
      containerId: null,
      currentOrganizationId: "org-active",
      limit: 20,
      offset: 0,
      sort: { direction: "asc", key: "name" },
    });
    expect(
      itemWindow.rows.map((row) =>
        row.itemKind === "document"
          ? { localId: row.localId, organizationId: row.organizationId ?? null }
          : null,
      ),
    ).toEqual([
      { localId: "local-active-orphan", organizationId: "org-active" },
      { localId: "local-unattributed-orphan", organizationId: null },
      { localId: "local-revoked-orphan", organizationId: "org-revoked" },
    ]);

    const recoveryFolders = await queries.listRecoveryFolders({
      accessibleOrganizationIds,
      currentOrganizationId: "org-active",
    });
    expect(
      recoveryFolders.map((folder) => ({
        containerId: folder.containerId,
        organizationId: folder.organizationId,
      })),
    ).toEqual([
      { containerId: "folder-revoked", organizationId: "org-revoked" },
    ]);
    expect(
      await queries.listRecoveryFolderMoveIds({
        accessibleOrganizationIds,
        currentOrganizationId: "org-active",
      }),
    ).toEqual(["folder-move-revoked"]);
    expect(
      await queries.loadOrphanedDocumentSummary({
        accessibleOrganizationIds,
        currentOrganizationId: "org-active",
        localId: "local-revoked-orphan",
      }),
    ).toMatchObject({ id: "local-revoked-orphan" });
    expect(
      await queries.loadOrphanedDocumentSummary({
        accessibleOrganizationIds,
        currentOrganizationId: "org-active",
        localId: "local-sibling-orphan",
      }),
    ).toBeNull();

    // Without accessibleOrganizationIds (or with an empty list while loading),
    // detached orgs stay excluded so other orgs never leak.
    const activeOnlySummary = await queries.getRecoverySummary({
      currentOrganizationId: "org-active",
    });
    expect(activeOnlySummary).toEqual({
      activeOrgItemCount: 3,
      detachedOrgItemCount: 0,
      noticeCount: 1,
      orphanedDocumentCount: 2,
      pendingFolderMoveCount: 0,
      retainedFolderCount: 0,
      totalCount: 3,
    });
    expect(
      await queries.getRecoverySummary({
        accessibleOrganizationIds: [],
        currentOrganizationId: "org-active",
      }),
    ).toEqual(activeOnlySummary);
    expect(
      (
        await queries.listLocalSyncNotices({
          accessibleOrganizationIds: [],
          currentOrganizationId: "org-active",
        })
      ).map((n) => n.id),
    ).toEqual([activeNotice.id]);

    // Scoped notices never leak another accessible organization's folder notices.
    expect(
      (
        await queries.listLocalSyncNotices({
          accessibleOrganizationIds,
          currentOrganizationId: "org-active",
        })
      )
        .map((n) => n.id)
        .sort(),
    ).toEqual([activeNotice.id, detachedNotice.id].sort());
    expect(
      (
        await queries.listLocalSyncNotices({
          accessibleOrganizationIds,
          currentOrganizationId: "org-sibling",
        })
      )
        .map((n) => n.id)
        .sort(),
    ).toEqual([detachedNotice.id, siblingNotice.id].sort());
    expect(await queries.dismissLocalSyncNotice(activeNotice.id)).toBe(true);
    expect(
      (
        await queries.listLocalSyncNotices({
          currentOrganizationId: "org-active",
        })
      ).map((n) => n.id),
    ).toEqual([]);

    // hasOrphanedDocuments ignores notice-only states when no orphaned docs/folders exist.
    await execSql(
      `DELETE FROM document_projection WHERE local_id = 'local-unattributed-orphan'`,
    );
    await notices.recordNotice({
      kind: "container_move_reverted",
      message: "Isolated org notice",
      objectId: "folder-empty-org",
      organizationId: "org-empty",
      refusalCode: "path_too_deep",
    });
    expect(
      await queries.hasOrphanedDocuments({
        accessibleOrganizationIds: [
          "org-active",
          "org-sibling",
          "org-revoked",
          "org-empty",
        ],
        currentOrganizationId: "org-empty",
      }),
    ).toBe(false);
    expect(
      (
        await queries.getRecoverySummary({
          accessibleOrganizationIds: [
            "org-active",
            "org-sibling",
            "org-revoked",
            "org-empty",
          ],
          currentOrganizationId: "org-empty",
        })
      ).noticeCount,
    ).toBe(1);
  } finally {
    close();
  }
});
