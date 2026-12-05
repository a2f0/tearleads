import { expect, test } from "bun:test";
import { createTestExecSql } from "@tearleads/test-utils";
import { CREATE_INTENT_HOLD_KINDS } from "../../../data/containers/shared/createIntentHoldMachine";
import { DocumentMoveIntentRepository } from "../../../data/persistence/container-contents/documentMoveIntentPersistence";
import { sqlDocumentsPersistence } from "../../../data/persistence/documents/documentsPersistence";
import { DocumentRecordRepository } from "../../../data/persistence/documents/records";
import { documentSyncVerdictTables } from "../../../data/sqlite/schema/documentSyncVerdictSchema";
import { ensureSqlTables } from "../../../data/sqlite/sqlSchema";
import { defaultContainerContentsPersistence } from "../containerPersistence";
import { loadDocumentInfo } from "../info/documentInfo";
import { listPendingWrites } from "../pendingWrites";
import { searchLocalDocuments } from "../search";
import {
  createNoteDoc,
  createPersistedDocument,
} from "../search/searchDocuments.testFixtures";
import {
  saveTestContainer,
  saveTestSyncedContainer,
} from "./documentQueries.testFixtures";
import { createContainerDocumentQueriesFromRuntime } from "./index";

const T0 = "2026-12-05T00:00:00.000Z";
const T1 = "2026-12-05T00:01:00.000Z";

test("document queries, search, pending writes, and document info surface typed refusal state", async () => {
  const { close, execSql } = await createTestExecSql(
    "document-sync-refusal-surfacing",
  );
  try {
    await defaultContainerContentsPersistence.ensureSchema(execSql);
    await sqlDocumentsPersistence.ensureSchema(execSql);
    await ensureSqlTables(execSql, documentSyncVerdictTables);
    const queries = createContainerDocumentQueriesFromRuntime({
      infra: { execSql },
    });

    await saveTestSyncedContainer({
      execSql,
      id: "root",
      name: "/",
      organizationId: "org-1",
      parentId: null,
      timestamp: T0,
    });
    await execSql(
      `UPDATE documents SET snapshot_end_version = 'vv-root'
       WHERE app_kind = 'container-metadata' AND local_id = 'root'`,
    );
    await saveTestContainer({
      execSql,
      id: "blocked-folder",
      name: "Deep Folder",
      organizationId: "org-1",
      parentId: "root",
      timestamp: T0,
    });
    await execSql(
      `INSERT INTO local_intents (
        id, lane, subject_id, target_container_id, intent_type, sync_status,
        hold_kind, hold_since, last_error, created_at, updated_at
      ) VALUES ('intent-deep', 'container.create', 'blocked-folder', 'root', 'container.create', 'pending', ?, NULL, NULL, ?, ?)`,
      [CREATE_INTENT_HOLD_KINDS.pathTooDeep, T0, T1],
    );

    const noteDoc = await createNoteDoc({
      body: "Quarterly refusal audit note",
      title: "Audit Note",
    });
    try {
      await createPersistedDocument({
        containerId: "root",
        doc: noteDoc,
        documentId: "remote-doc-1",
        execSql,
        localId: "local-doc-1",
        title: "Audit Note",
        updatedAt: T0,
      });
    } finally {
      noteDoc.free();
    }

    const records = new DocumentRecordRepository(execSql);
    await records.recordDocumentSyncFailure(
      { appKind: "documents", localId: "local-doc-1" },
      {
        attemptedAt: T1,
        code: "write_access_denied",
        message: "Write access denied by the server (403)",
      },
    );
    await execSql(
      `INSERT INTO document_void_updates (
        app_kind, local_id, document_id, update_id, stage, message, attempts, judge, voided_at
      ) VALUES
        ('documents', 'local-doc-1', 'remote-doc-1', 'void-1', 'payload', 'mismatched payload', NULL, 'judge-1', ?),
        ('documents', 'local-doc-1', 'remote-doc-1', 'void-retry', 'loro_runtime', 'transient runtime error', 1, 'judge-1', ?)`,
      [T1, T1],
    );
    await execSql(
      `INSERT INTO document_peer_preemptions (
        app_kind, local_id, document_id, update_id, peer_id, writer_user_id, author_fingerprint, noticed_at
      ) VALUES ('documents', 'local-doc-1', 'remote-doc-1', 'preempt-1', 'peer-1', 'other-user', 'fp-other', ?)`,
      [T1],
    );

    const syncState = await queries.loadDocumentSyncState("local-doc-1");
    if (!syncState) {
      throw new Error("Expected document sync state");
    }
    expect(syncState).toEqual({
      category: "access-lost",
      lastError: "Write access denied by the server (403)",
      pendingAttachmentBytes: 0,
      pendingAttachmentCount: 0,
      pendingUpdateCount: 0,
      refusalCode: "write_access_denied",
      status: "error",
    });

    const items = await queries.listContainerItemWindow({
      containerId: "root",
      limit: 50,
      offset: 0,
      sort: { direction: "asc", key: "name" },
    });
    const docRow = items.rows.find(
      (row) => row.itemKind === "document" && row.localId === "local-doc-1",
    );
    const folderRow = items.rows.find(
      (row) => row.itemKind === "container" && row.id === "blocked-folder",
    );
    expect(docRow?.syncState).toEqual(syncState);
    expect(folderRow?.syncState).toMatchObject({
      category: "limit-exceeded",
      refusalCode: "path_too_deep",
      status: "blocked",
    });

    const sidebar = await queries.listContainerDocumentSidebarWindow({
      containerId: "root",
      limit: 50,
      offset: 0,
    });
    expect(sidebar.rows[0]?.syncState).toEqual(syncState);

    const search = await searchLocalDocuments({
      execSql,
      query: "Quarterly",
      scope: { kind: "global" },
    });
    expect(search.rows[0]?.syncState).toEqual(syncState);

    const info = await loadDocumentInfo({
      apiClient: {
        getDocumentEditAttribution: async () => null,
        getDocumentWriterProjection: async () => null,
        listDocumentAttachments: async () => null,
        listDocumentEditAttributionRanges: async () => null,
      },
      execSql,
      localId: "local-doc-1",
      remoteInfoMode: "never",
      reportSecurityIncident: async () => undefined,
    });
    expect(info.local).toMatchObject({
      peerPreemptionCount: 1,
      syncCategory: "access-lost",
      syncFailureAttemptedAt: T1,
      syncFailureCode: "write_access_denied",
      syncFailureMessage: "Write access denied by the server (403)",
      syncStatus: "error",
      voidUpdateCount: 1,
    });

    // A blocked placement intent overrides the document's sync state cleanly.
    const moveIntents = new DocumentMoveIntentRepository(execSql);
    await moveIntents.enqueueMoveIntent({
      documentId: "remote-doc-1",
      localId: "local-doc-1",
      sourceContainerId: "root",
      targetContainerId: "deleted-folder",
    });
    await moveIntents.recordMoveIntentError({
      code: "destination_deleted",
      documentId: "remote-doc-1",
      message: "Remote document move cites a container deleted on the server",
      unavailable: true,
    });

    const blockedState = await queries.loadDocumentSyncState("local-doc-1");
    expect(blockedState).toMatchObject({
      category: "limit-exceeded",
      refusalCode: "destination_deleted",
      status: "blocked",
    });
    const pending = await listPendingWrites(execSql);
    const queuedDoc = pending.find((item) => item.localId === "local-doc-1");
    expect(queuedDoc).toMatchObject({
      category: "limit-exceeded",
      primaryRefusalCode: "destination_deleted",
      status: "blocked",
    });

    // A waiting refusal (e.g. 2FA required) stays pending rather than flashing an error badge.
    await moveIntents.enqueueMoveIntent({
      documentId: "remote-doc-1",
      localId: "local-doc-1",
      sourceContainerId: "root",
      targetContainerId: "folder-1",
    });
    await moveIntents.recordMoveIntentError({
      code: "two_factor_required",
      documentId: "remote-doc-1",
      message: "The organization requires two-factor sign-in (403)",
    });
    expect(await queries.loadDocumentSyncState("local-doc-1")).toMatchObject({
      category: "waiting",
      refusalCode: "two_factor_required",
      status: "pending",
    });
    const waitingPending = await listPendingWrites(execSql);
    expect(
      waitingPending.find((item) => item.localId === "local-doc-1"),
    ).toMatchObject({
      category: "waiting",
      primaryRefusalCode: "two_factor_required",
      status: "pending",
    });
  } finally {
    close();
  }
});
