import { expect, test } from "bun:test";
import { execDatabaseStatement } from "@tearleads/sqlite-worker/load-sqlite3";
import { initTestSqliteDatabase } from "@tearleads/test-utils";
import { loadStoredDocument } from "../../../../test/helpers/data/storedDocumentCheckpoints";
import {
  type ClientSQLitePersistenceRuntime,
  createClientSQLitePersistenceRuntime,
} from "../../sqlite/sqlitePersistenceRuntime";
import type { ExecSql, SqlArrayRow, SqlRow } from "../../sqlite/sqlSchema";
import { sqlDocumentsPersistence } from "./documentsPersistence";
import type { PendingUpdateFields } from "./records";
import type { StoredDocumentRecord } from "./types";

const LOCAL_ID = "local-document";
const QUEUED_UPDATE: PendingUpdateFields = {
  partialEndVersionVector: "end",
  partialStartVersionVector: "start",
  updateData: "dXBkYXRl",
};
const RELINK = {
  accessEpoch: 2,
  containerId: "replacement-container",
  documentId: "replacement-document",
  localId: LOCAL_ID,
};

async function openTestConnection(input: {
  dbName: string;
  key: string;
}): Promise<{
  close: () => void;
  runtime: ClientSQLitePersistenceRuntime;
}> {
  const db = await initTestSqliteDatabase({
    ...input,
    cipher: "chacha20",
  });
  return {
    close: () => db.close(),
    runtime: createClientSQLitePersistenceRuntime({
      exec: async (options) => ({
        rows: execDatabaseStatement(db, options) as Array<SqlRow | SqlArrayRow>,
      }),
    }),
  };
}

/** The schema and an empty `local-document` record in the given placement. */
async function saveEmptyDocument(
  execSql: ExecSql,
  placement: { containerId: string; documentId: string | null },
) {
  await sqlDocumentsPersistence.ensureSchema(execSql);
  await sqlDocumentsPersistence.saveDocument(execSql, {
    accessEpoch: 1,
    ...placement,
    id: LOCAL_ID,
    snapshotEndVersion: "",
    text: "",
  });
}

function attachmentRows(storageKey: string, contentSha256 = "0".repeat(64)) {
  return {
    localAttachments: [
      {
        blobId: null,
        byteLength: 4,
        contentSha256,
        detachedAt: null,
        localId: LOCAL_ID,
        mimeType: "text/plain",
        slotId: "slot-1",
        storageKey,
      },
    ],
    pendingAttachments: [
      {
        contentSha256,
        byteLength: 4,
        localId: LOCAL_ID,
        mimeType: "text/plain",
        name: `${storageKey}.txt`,
        slotId: "slot-1",
        storageKey,
      },
    ],
  };
}

/** Stage `storageKey`'s bytes into slot-1 against `expectedRecord`. */
function stageAttachment(
  execSql: ExecSql,
  input: {
    contentSha256?: string;
    expectedRecord: StoredDocumentRecord;
    pendingUpdate?: PendingUpdateFields;
    snapshotEndVersion: string;
    storageKey: string;
  },
) {
  return sqlDocumentsPersistence.commitDocumentMutation(
    execSql,
    {
      acceptedPendingUpdateIds: [],
      attachmentStaging: attachmentRows(input.storageKey, input.contentSha256),
      document: {
        ...input.expectedRecord,
        snapshotEndVersion: input.snapshotEndVersion,
      },
      expectedRecord: input.expectedRecord,
      pendingUpdate: input.pendingUpdate,
      settleAcceptedPendingOnConflict: false,
    },
    async () => undefined,
  );
}

/** Remove slot-1's `storageKey` rows against `expectedRecord`. */
function removeAttachment(
  execSql: ExecSql,
  expectedRecord: StoredDocumentRecord,
  storageKey: string,
) {
  return sqlDocumentsPersistence.commitDocumentMutation(
    execSql,
    {
      acceptedPendingUpdateIds: [],
      attachmentRemoval: { mode: "delete", slotId: "slot-1", storageKey },
      document: { ...expectedRecord, snapshotEndVersion: "removed" },
      expectedRecord,
      settleAcceptedPendingOnConflict: false,
    },
    async () => undefined,
  );
}

async function listAttachments(execSql: ExecSql) {
  return {
    pending: await sqlDocumentsPersistence.listPendingAttachments(
      execSql,
      LOCAL_ID,
    ),
    local: await sqlDocumentsPersistence.listLocalAttachments(
      execSql,
      LOCAL_ID,
    ),
  };
}

test("a relink between byte staging and the attachment mutation leaves no old-identity rows", async () => {
  const dbName = `/${crypto.randomUUID()}.db`;
  const first = await openTestConnection({ dbName, key: "attachment-race" });
  const { execSql } = first.runtime;
  await saveEmptyDocument(execSql, {
    containerId: "old-container",
    documentId: "old-document",
  });
  const second = await openTestConnection({ dbName, key: "attachment-race" });
  try {
    await Promise.all(
      [execSql, second.runtime.execSql].map((connection) =>
        connection("PRAGMA busy_timeout = 5000"),
      ),
    );
    const staleRecord = await loadStoredDocument(execSql, LOCAL_ID);
    await sqlDocumentsPersistence.relinkPersistedDocument(
      second.runtime.execSql,
      RELINK,
    );

    await expect(
      stageAttachment(execSql, {
        expectedRecord: staleRecord,
        pendingUpdate: QUEUED_UPDATE,
        snapshotEndVersion: "stale-attachment-version",
        storageKey: "stale-storage",
      }),
    ).resolves.toMatchObject({ committed: false });
    expect(await listAttachments(execSql)).toEqual({ local: [], pending: [] });
    expect(
      await sqlDocumentsPersistence.listPendingUpdates(execSql, LOCAL_ID),
    ).toEqual([]);
    expect(
      await sqlDocumentsPersistence.loadHistoryRestoreState(execSql, LOCAL_ID),
    ).toBeNull();
    expect(
      await sqlDocumentsPersistence.loadDocument(execSql, LOCAL_ID),
    ).toMatchObject({ documentId: "replacement-document" });
  } finally {
    first.close();
    second.close();
  }
});

test("a queue insertion failure rolls back every staged attachment row", async () => {
  const connection = await openTestConnection({
    dbName: `/${crypto.randomUUID()}.db`,
    key: "attachment-rollback",
  });
  try {
    const execSql = connection.runtime.execSql;
    await saveEmptyDocument(execSql, {
      containerId: "container",
      documentId: "document",
    });
    await execSql(`
      CREATE TRIGGER reject_attachment_history
      BEFORE INSERT ON document_history_updates
      BEGIN
        SELECT RAISE(ABORT, 'forced attachment history failure');
      END
    `);
    const currentRecord = await loadStoredDocument(execSql, LOCAL_ID);

    await expect(
      stageAttachment(execSql, {
        expectedRecord: currentRecord,
        pendingUpdate: QUEUED_UPDATE,
        snapshotEndVersion: "rolled-back-version",
        storageKey: "rolled-back-storage",
      }),
    ).rejects.toThrow();
    expect(await listAttachments(execSql)).toEqual({ local: [], pending: [] });
    expect(
      await sqlDocumentsPersistence.listPendingUpdates(execSql, LOCAL_ID),
    ).toEqual([]);
    expect(
      await sqlDocumentsPersistence.loadDocument(execSql, LOCAL_ID),
    ).toMatchObject({ snapshotEndVersion: "" });
  } finally {
    connection.close();
  }
});

test("successful slot replacement queues the displaced blob key", async () => {
  const connection = await openTestConnection({
    dbName: `/${crypto.randomUUID()}.db`,
    key: "attachment-replacement-reclaim",
  });
  try {
    const execSql = connection.runtime.execSql;
    await saveEmptyDocument(execSql, {
      containerId: "container",
      documentId: "document",
    });
    await stageAttachment(execSql, {
      expectedRecord: await loadStoredDocument(execSql, LOCAL_ID),
      snapshotEndVersion: "attached",
      storageKey: "displaced-storage",
    });
    await stageAttachment(execSql, {
      expectedRecord: await loadStoredDocument(execSql, LOCAL_ID),
      contentSha256: "1".repeat(64),
      snapshotEndVersion: "replaced",
      storageKey: "replacement-storage",
    });

    expect(
      await execSql(
        "SELECT storage_key FROM document_orphan_blob_reclaims ORDER BY storage_key",
      ),
    ).toEqual([{ storage_key: "displaced-storage" }]);
    // The replaced slot's local row carries the replacement's digest, so a
    // reload does not read the new bytes as an intent mismatch.
    const replacement = {
      contentSha256: "1".repeat(64),
      storageKey: "replacement-storage",
    };
    expect(await listAttachments(execSql)).toMatchObject({
      local: [replacement],
      pending: [replacement],
    });
  } finally {
    connection.close();
  }
});

test("a stale removal cannot change attachment rows after a relink", async () => {
  const connection = await openTestConnection({
    dbName: `/${crypto.randomUUID()}.db`,
    key: "attachment-removal-cas",
  });
  try {
    const execSql = connection.runtime.execSql;
    await saveEmptyDocument(execSql, {
      containerId: "old-container",
      documentId: "old-document",
    });
    await stageAttachment(execSql, {
      expectedRecord: await loadStoredDocument(execSql, LOCAL_ID),
      snapshotEndVersion: "attached",
      storageKey: "retained-storage",
    });
    const attachedRecord = await loadStoredDocument(execSql, LOCAL_ID);

    await sqlDocumentsPersistence.relinkPersistedDocument(execSql, RELINK);
    await expect(
      removeAttachment(execSql, attachedRecord, "retained-storage"),
    ).resolves.toMatchObject({ committed: false });
    expect(await listAttachments(execSql)).toMatchObject({
      local: [{ detachedAt: null, storageKey: "retained-storage" }],
      pending: [{ storageKey: "retained-storage" }],
    });
  } finally {
    connection.close();
  }
});

test("local-only attachment removal durably queues its blob key", async () => {
  const connection = await openTestConnection({
    dbName: `/${crypto.randomUUID()}.db`,
    key: "attachment-removal-reclaim",
  });
  try {
    const execSql = connection.runtime.execSql;
    await saveEmptyDocument(execSql, {
      containerId: "container",
      documentId: null,
    });
    await stageAttachment(execSql, {
      expectedRecord: await loadStoredDocument(execSql, LOCAL_ID),
      snapshotEndVersion: "attached",
      storageKey: "removed-storage",
    });
    await removeAttachment(
      execSql,
      await loadStoredDocument(execSql, LOCAL_ID),
      "removed-storage",
    );

    expect(
      await execSql("SELECT storage_key FROM document_orphan_blob_reclaims"),
    ).toEqual([{ storage_key: "removed-storage" }]);
    expect(await listAttachments(execSql)).toEqual({ local: [], pending: [] });
  } finally {
    connection.close();
  }
});
