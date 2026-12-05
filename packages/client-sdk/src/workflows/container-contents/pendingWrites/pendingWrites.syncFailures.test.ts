import { expect, test } from "bun:test";
import { createTestExecSql } from "@tearleads/test-utils";
import { CREATE_INTENT_HOLD_KINDS } from "../../../data/containers/shared/createIntentHoldMachine";
import { sqlDocumentsPersistence } from "../../../data/persistence/documents/documentsPersistence";
import { DocumentRecordRepository } from "../../../data/persistence/documents/records";
import type { ExecSql } from "../../../data/sqlite/sqlSchema";
import { defaultContainerContentsPersistence } from "../containerPersistence";
import {
  ensurePendingWriteSchema,
  insertTestPendingUpdate,
  saveTestSyncedContainer,
} from "../documentQueries/documentQueries.testFixtures";
import {
  carriesLocalWrites,
  listPendingWrites,
  resetPendingWriteRetryState,
} from "./index";

const T0 = "2026-01-01T00:00:00.000Z";
const T1 = "2026-01-01T00:00:01.000Z";
const T2 = "2026-01-01T00:00:02.000Z";

const DOCUMENT_SCOPE = { appKind: "documents", localId: "local-document" };

async function saveSharedOrgContainerWithPendingDocument(
  execSql: ExecSql,
): Promise<void> {
  await saveTestSyncedContainer({
    accessLevel: "write",
    execSql,
    id: "shared-container",
    name: "Shared",
    organizationId: "peer-organization",
    timestamp: T0,
  });
  await sqlDocumentsPersistence.saveDocument(
    execSql,
    {
      accessEpoch: 1,
      accessStateHash: null,
      containerId: "shared-container",
      documentId: "remote-document",
      documentKind: "note",
      id: "local-document",
      snapshotEndVersion: "",
      text: "",
      title: "Shared note",
    },
    { updatedAt: T0 },
  );
  await insertTestPendingUpdate({
    appKind: "documents",
    createdAt: T1,
    execSql,
    id: "denied-update",
    localId: "local-document",
  });
}

test("a recorded terminal failure surfaces as an errored queue item", async () => {
  const { close, execSql } = await createTestExecSql(
    "pending-writes-sync-failure",
  );
  const records = new DocumentRecordRepository(execSql);
  try {
    await ensurePendingWriteSchema(execSql);
    await saveSharedOrgContainerWithPendingDocument(execSql);

    await records.recordDocumentSyncFailure(DOCUMENT_SCOPE, {
      attemptedAt: T2,
      message: "Write access denied by the server (403)",
    });

    const items = await listPendingWrites(execSql);
    const document = items.find((item) => item.localId === "local-document");
    expect(document).toMatchObject({
      organizationId: "peer-organization",
      status: "error",
    });
    expect(document?.operations).toEqual([
      expect.objectContaining({
        kind: "update",
        lastAttemptedAt: T2,
        lastError: "Write access denied by the server (403)",
      }),
    ]);

    await records.clearDocumentSyncFailure(DOCUMENT_SCOPE);
    const cleared = await listPendingWrites(execSql);
    expect(
      cleared.find((item) => item.localId === "local-document"),
    ).toMatchObject({ status: "pending" });
  } finally {
    close();
  }
});

// Edge-case row 13: a refused read-only revalidation records a durable
// failure row with NO pending work. The queue must still surface it — and
// must not duplicate the item once real pending work exists (the pending
// candidates carry the same failure through their own joins).
test("a failure with no pending work surfaces as its own queue item", async () => {
  const { close, execSql } = await createTestExecSql(
    "pending-writes-failure-only",
  );
  const records = new DocumentRecordRepository(execSql);
  try {
    await ensurePendingWriteSchema(execSql);
    await sqlDocumentsPersistence.saveDocument(
      execSql,
      {
        accessEpoch: 1,
        accessStateHash: null,
        containerId: null,
        documentId: "remote-document",
        documentKind: "note",
        id: "local-document",
        snapshotEndVersion: "",
        text: "",
        title: "Stale note",
      },
      { updatedAt: T0 },
    );

    await records.recordDocumentSyncFailure(DOCUMENT_SCOPE, {
      attemptedAt: T2,
      message: "Remote revalidation failed: container unavailable (409)",
    });

    const items = await listPendingWrites(execSql);
    const failureItems = items.filter(
      (item) => item.localId === "local-document",
    );
    expect(failureItems).toHaveLength(1);
    expect(failureItems[0]).toMatchObject({ status: "error" });
    expect(failureItems[0]?.operations).toEqual([
      expect.objectContaining({
        kind: "revalidation",
        lastAttemptedAt: T2,
        lastError: "Remote revalidation failed: container unavailable (409)",
      }),
    ]);
    // It reports a failed read only; nothing local waits to upload, so it
    // never blocks pausing the document's organization.
    expect(failureItems.some(carriesLocalWrites)).toBe(false);

    // Real pending work absorbs the failure instead of duplicating the item.
    await insertTestPendingUpdate({
      appKind: "documents",
      createdAt: T1,
      execSql,
      id: "queued-edit",
      localId: "local-document",
    });
    const withPending = await listPendingWrites(execSql);
    const combined = withPending.filter(
      (item) => item.localId === "local-document",
    );
    expect(combined).toHaveLength(1);
    expect(combined[0]?.operations).toHaveLength(1);
    expect(combined[0]?.operations[0]).toMatchObject({
      count: 1,
      kind: "update",
      lastError: "Remote revalidation failed: container unavailable (409)",
    });
    expect(combined.every(carriesLocalWrites)).toBe(true);

    // A later clean pass clears the row and the failure-only item with it.
    await records.clearDocumentSyncFailure(DOCUMENT_SCOPE);
    await execSql(
      "DELETE FROM document_history_updates WHERE update_id IS NOT NULL",
    );
    const cleared = await listPendingWrites(execSql);
    expect(
      cleared.find((item) => item.localId === "local-document"),
    ).toBeUndefined();
  } finally {
    close();
  }
});

test("a metadata quarantine with no pending updates stays visible", async () => {
  const { close, execSql } = await createTestExecSql(
    "pending-writes-metadata-failure-only",
  );
  try {
    await ensurePendingWriteSchema(execSql);
    await saveTestSyncedContainer({
      accessLevel: "write",
      execSql,
      id: "quarantined-container",
      name: "Quarantined",
      organizationId: "metadata-organization",
      timestamp: T0,
    });
    await new DocumentRecordRepository(execSql).recordDocumentSyncFailure(
      { appKind: "container-metadata", localId: "quarantined-container" },
      {
        attemptedAt: T2,
        message: "Incoming metadata update failed validation",
      },
    );

    const failureOnly = (await listPendingWrites(execSql)).filter(
      (item) => item.localId === "quarantined-container",
    );
    expect(failureOnly).toHaveLength(1);
    expect(failureOnly[0]).toMatchObject({
      containerId: "quarantined-container",
      objectKind: "container",
      organizationId: "metadata-organization",
      status: "error",
    });
    expect(failureOnly[0]?.operations).toEqual([
      expect.objectContaining({
        count: 0,
        kind: "revalidation",
        lastError: "Incoming metadata update failed validation",
      }),
    ]);

    await insertTestPendingUpdate({
      appKind: "container-metadata",
      createdAt: T1,
      execSql,
      id: "metadata-update",
      localId: "quarantined-container",
    });
    const withPending = (await listPendingWrites(execSql)).filter(
      (item) => item.localId === "quarantined-container",
    );
    expect(withPending).toHaveLength(1);
    expect(withPending[0]?.operations).toEqual([
      expect.objectContaining({
        count: 1,
        kind: "update",
        lastError: "Incoming metadata update failed validation",
      }),
    ]);
  } finally {
    close();
  }
});

test("queue items keep their org id after the shared container is removed", async () => {
  const { close, execSql } = await createTestExecSql(
    "pending-writes-org-retention",
  );
  try {
    await ensurePendingWriteSchema(execSql);
    await saveSharedOrgContainerWithPendingDocument(execSql);

    // Access revocation tombstones the shared container locally; the pending
    // document update survives it. The org id must survive too instead of
    // rendering as "-" in the write queue.
    await defaultContainerContentsPersistence.deleteContainers(execSql, [
      {
        containerId: "shared-container",
        reason: "access_revoked",
        updatedAt: T2,
      },
    ]);

    const items = await listPendingWrites(execSql);
    const document = items.find((item) => item.localId === "local-document");
    expect(document).toMatchObject({
      containerId: null,
      organizationId: "peer-organization",
    });
  } finally {
    close();
  }
});

// "Retry sync" on a failure-only item must not consume the failure row: with
// no queued work there is no lane to re-drive, so the row doubles as the
// priming ticket and clears on the next clean pass. With queued work the
// retry keeps its row-11 semantics and clears the row with the budget reset.
test("retry keeps a failure-only row and clears it with queued work", async () => {
  const { close, execSql } = await createTestExecSql(
    "pending-writes-retry-keeps-row",
  );
  try {
    await ensurePendingWriteSchema(execSql);
    await sqlDocumentsPersistence.saveDocument(
      execSql,
      {
        accessEpoch: 1,
        accessStateHash: null,
        containerId: null,
        documentId: "remote-document",
        documentKind: "note",
        id: "local-document",
        snapshotEndVersion: "",
        text: "",
        title: "Stale note",
      },
      { updatedAt: T0 },
    );
    await new DocumentRecordRepository(execSql).recordDocumentSyncFailure(
      DOCUMENT_SCOPE,
      {
        attemptedAt: T2,
        message: "Remote revalidation failed: container unavailable (409)",
      },
    );

    await resetPendingWriteRetryState(execSql, {
      localId: "local-document",
      namespace: null,
      objectKind: "document",
    });
    const kept = await listPendingWrites(execSql);
    expect(
      kept.find((item) => item.localId === "local-document"),
    ).toMatchObject({ status: "error" });

    await insertTestPendingUpdate({
      appKind: "documents",
      createdAt: T1,
      execSql,
      id: "retry-edit",
      localId: "local-document",
    });
    await resetPendingWriteRetryState(execSql, {
      localId: "local-document",
      namespace: null,
      objectKind: "document",
    });
    const cleared = await listPendingWrites(execSql);
    expect(
      cleared.find((item) => item.localId === "local-document"),
    ).toMatchObject({ status: "pending" });
  } finally {
    close();
  }
});

test.each([
  [
    CREATE_INTENT_HOLD_KINDS.awaitingParentListing,
    "awaiting_parent_listing",
    "waiting",
  ],
  [CREATE_INTENT_HOLD_KINDS.slotTaken, "slot_taken", "waiting"],
  [CREATE_INTENT_HOLD_KINDS.pathTooDeep, "path_too_deep", "limit-exceeded"],
] as const)(
  "a held create intent surfaces as blocked with its typed reason: %s",
  async (holdKind, refusalCode, category) => {
    const { close, execSql } = await createTestExecSql(
      "pending-writes-held-system-create",
    );
    try {
      await ensurePendingWriteSchema(execSql);
      await execSql(
        `INSERT INTO local_intents (
        id, lane, subject_id, target_container_id, intent_type, sync_status,
        hold_kind, hold_since, last_error, created_at, updated_at
      ) VALUES (?, 'container.create', ?, ?, 'container.create', 'pending', ?, ?, NULL, ?, ?)`,
        [
          "create-contacts",
          "local-contacts",
          "account-root",
          holdKind,
          holdKind === CREATE_INTENT_HOLD_KINDS.awaitingParentListing
            ? T1
            : null,
          T0,
          T1,
        ],
      );

      const items = await listPendingWrites(execSql);
      const contacts = items.find((item) => item.localId === "local-contacts");
      expect(contacts).toMatchObject({
        category,
        primaryRefusalCode: refusalCode,
        status: "blocked",
      });
      expect(contacts?.operations).toEqual([
        expect.objectContaining({
          category,
          kind: "create",
          lastError: null,
          refusalCode,
          status: "blocked",
        }),
      ]);
    } finally {
      close();
    }
  },
);

test("a create intent with real error text and no hold surfaces as error, not blocked", async () => {
  const { close, execSql } = await createTestExecSql(
    "pending-writes-create-real-error",
  );
  try {
    await ensurePendingWriteSchema(execSql);
    await execSql(
      `INSERT INTO local_intents (
        id, lane, subject_id, target_container_id, intent_type, sync_status,
        hold_kind, hold_since, last_error, created_at, updated_at
      ) VALUES (?, 'container.create', ?, ?, 'container.create', 'pending', NULL, NULL, ?, ?, ?)`,
      [
        "create-folder",
        "local-folder",
        "account-root",
        "Container create waits for a listing of its parent",
        T0,
        T1,
      ],
    );

    const items = await listPendingWrites(execSql);
    const folder = items.find((item) => item.localId === "local-folder");
    expect(folder).toMatchObject({
      category: "sync-problem",
      primaryRefusalCode: "server_rejected",
      status: "error",
    });
    expect(folder?.operations).toEqual([
      expect.objectContaining({
        category: "sync-problem",
        kind: "create",
        lastError: "Container create waits for a listing of its parent",
        refusalCode: "server_rejected",
        status: "pending",
      }),
    ]);
  } finally {
    close();
  }
});
