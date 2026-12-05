import { expect, test } from "bun:test";
import { createTestExecSql } from "@tearleads/test-utils";
import {
  insertQueuedUpdateRows,
  QUEUED_UPDATES_SQL,
} from "../../../../../test/helpers/data/queuedUpdateRows";
import { DocumentSyncUpdateIsolationError } from "../../../../data/documents/shared/sync/documentSyncUpdateIsolation";
import { deleteDocumentPlacements } from "../../../../data/persistence/container-contents/documentContainerProjectionPersistence";
import { sqlDocumentsPersistence } from "../../../../data/persistence/documents/documentsPersistence";
import { DocumentRecordRepository } from "../../../../data/persistence/documents/records";
import { runSerializedSqlMutation } from "../../../../data/sqlite/sqlExec";
import type { DocumentRecord } from "../../../../workflows/documents/persistence";
import { createPrincipalPolicyOperation } from "../../../../workflows/principals/principalPolicyService";
import type {
  DocumentState,
  DocumentStoreState,
  EncapsulationKeyPair,
} from "../state";
import { captureDocumentStoreSyncGeneration } from "./syncGeneration";
import { deleteUpstreamDeletedDocument } from "./syncRequest";
import {
  documentIncomingUpdateIsolationFailureHandler,
  documentRevalidationFailureHandler,
  documentTerminalSubmitFailureHandler,
  ensureRemoteDocument,
} from "./syncShared";

// Failures live on the scope's `documents` row, so every recording scope
// starts from a stored document, as a running document store's does.
async function seedStoredDocument(
  execSql: Parameters<typeof sqlDocumentsPersistence.ensureSchema>[0],
  localId: string,
): Promise<void> {
  await sqlDocumentsPersistence.ensureSchema(execSql);
  await sqlDocumentsPersistence.saveDocument(execSql, {
    accessEpoch: 1,
    containerId: null,
    documentId: null,
    id: localId,
    snapshotEndVersion: "",
    text: "",
  });
}

test("incoming poison updates record a durable document-scoped quarantine", async () => {
  const { close, execSql } = await createTestExecSql("incoming-quarantine");
  try {
    await seedStoredDocument(execSql, "quarantined-doc");
    const state = {
      localId: "quarantined-doc",
      runtime: { infra: { execSql }, util: {} },
    } as unknown as DocumentStoreState;
    const failure = new DocumentSyncUpdateIsolationError({
      cause: new Error("invalid Loro payload"),
      stage: "loro_import",
      updateId: "550e8400-e29b-41d4-a716-4466554400aa",
    });

    await documentIncomingUpdateIsolationFailureHandler(state)(failure);

    expect(
      await execSql(
        `SELECT sync_failure_message AS message
         FROM documents
         WHERE app_kind = 'documents' AND local_id = 'quarantined-doc'`,
      ),
    ).toEqual([
      {
        message: failure.message,
      },
    ]);
  } finally {
    close();
  }
});

// Edge-case row 13's durable surface, with row 9's suppression intact: a
// refused read-only revalidation lands on the document's failure row, but a
// read-only 403 records nothing (it must never flag unattempted local edits).
test("revalidation failures record durably except read-only 403s", async () => {
  const { close, execSql } = await createTestExecSql("revalidation-record");
  const records = new DocumentRecordRepository(execSql);
  try {
    await seedStoredDocument(execSql, "revalidating-doc");
    const state = {
      localId: "revalidating-doc",
      runtime: { infra: { execSql } },
    } as unknown as DocumentStoreState;
    const handler = documentRevalidationFailureHandler(state);

    await handler({ message: "denied", status: 403 });
    expect(await records.hasRecordedTerminalSyncFailures()).toBe(false);

    await handler({
      message: "Container for this document is unavailable",
      status: 409,
    });
    expect(await records.hasRecordedTerminalSyncFailures()).toBe(true);
  } finally {
    close();
  }
});

// Row 3's local-only orphan: a null container scope can never create, and
// the lane must leave a durable failure row rather than going silent.
test("a container-less local-only create records a terminal failure", async () => {
  const { close, execSql } = await createTestExecSql("orphan-create-failure");
  const records = new DocumentRecordRepository(execSql);
  try {
    await seedStoredDocument(execSql, "orphaned-local-only");
    const state = {
      localId: "orphaned-local-only",
      runtime: {
        infra: { execSql },
        state: { containerId: null },
        util: { log: () => undefined },
      },
    } as unknown as DocumentStoreState;
    const record = { documentId: null } as unknown as DocumentRecord;

    const result = await ensureRemoteDocument(
      state,
      {} as unknown as DocumentState,
      record,
      {} as unknown as EncapsulationKeyPair,
      createPrincipalPolicyOperation(),
    );

    expect(result).toBe(record);
    expect(await records.hasRecordedTerminalSyncFailures()).toBe(true);
  } finally {
    close();
  }
});

// Row 3 → row 1 under a null container scope: authoritative remote deletion
// settles without consulting the container — clean copies destroy immediately,
// while copies with unsynced offline edits detach read-only into Recovery.
test("a null-scoped orphan settles authoritative deletion by wiping clean copies and preserving dirty edits", async () => {
  const { close, execSql } = await createTestExecSql("orphan-remote-delete");
  try {
    await sqlDocumentsPersistence.ensureSchema(execSql);
    await sqlDocumentsPersistence.saveDocument(
      execSql,
      {
        accessEpoch: 1,
        accessStateHash: null,
        containerId: "tombstoned-container",
        documentId: "remote-clean-orphan",
        documentKind: "note",
        id: "clean-orphan-doc",
        snapshotEndVersion: "",
        text: "synced note",
        title: "synced note",
      },
      { updatedAt: "2026-07-23T14:19:12.658Z" },
    );
    const cleanRecord = await sqlDocumentsPersistence.loadDocument(
      execSql,
      "clean-orphan-doc",
    );
    if (!cleanRecord) {
      throw new Error("expected seeded clean document record");
    }
    const cleanDoc = {} as unknown as DocumentState;
    const resolveProjectionUserKey = () => null;
    const cleanState = {
      doc: cleanDoc,
      listeners: new Set(),
      localId: "clean-orphan-doc",
      localWriteGeneration: 0,
      locallyAcceptedUpdateIds: new Set(),
      persistence: sqlDocumentsPersistence,
      record: cleanRecord,
      resolveProjectionUserKey,
      runtime: {
        auth: { isAuthenticated: true, organizationId: "org-1", userId: "u-1" },
        crypto: {
          encapsulationKeyPair: null,
          signingKeyPair: null,
          userEncryptionSecretKeys: [],
        },
        deleteDocumentPlacements,
        infra: { documentProjectors: null, execSql },
        state: { containerId: null, domainScope: "scope" },
        util: { log: () => undefined },
      },
      snapshot: { attachments: [], attachmentStatusBySlotId: {}, ready: true },
      startupProbe: { status: "wanted" },
    } as unknown as DocumentStoreState;
    const cleanGeneration = captureDocumentStoreSyncGeneration(
      cleanState,
      cleanDoc,
    );
    if (!cleanGeneration) {
      throw new Error("expected a live document-store generation");
    }
    await deleteUpstreamDeletedDocument(
      cleanState,
      cleanGeneration,
      cleanRecord,
      "remote-clean-orphan",
    );
    expect(
      await sqlDocumentsPersistence.loadDocument(execSql, "clean-orphan-doc"),
    ).toBeFalsy();

    await sqlDocumentsPersistence.saveDocument(
      execSql,
      {
        accessEpoch: 1,
        accessStateHash: null,
        containerId: "tombstoned-container",
        documentId: "remote-orphan",
        documentKind: "note",
        id: "orphan-doc",
        snapshotEndVersion: "",
        text: "queued edit",
        title: "queued edit",
      },
      { updatedAt: "2026-07-23T14:19:12.658Z" },
    );
    await insertQueuedUpdateRows(execSql, [
      {
        appKind: "documents",
        createdAt: "2026-07-23T14:19:13.000Z",
        id: "orphan-edit",
        localId: "orphan-doc",
        partialEndVersionVector: "{}",
        partialStartVersionVector: "{}",
        updateData: "payload",
      },
    ]);
    const record = await sqlDocumentsPersistence.loadDocument(
      execSql,
      "orphan-doc",
    );
    if (!record) {
      throw new Error("expected seeded document record");
    }

    const doc = {} as unknown as DocumentState;
    const state = {
      doc,
      listeners: new Set(),
      localId: "orphan-doc",
      localWriteGeneration: 0,
      locallyAcceptedUpdateIds: new Set(),
      persistence: sqlDocumentsPersistence,
      record,
      resolveProjectionUserKey,
      runtime: {
        auth: { isAuthenticated: true, organizationId: "org-1", userId: "u-1" },
        crypto: {
          encapsulationKeyPair: null,
          signingKeyPair: null,
          userEncryptionSecretKeys: [],
        },
        deleteDocumentPlacements,
        infra: { documentProjectors: null, execSql },
        state: { containerId: null, domainScope: "scope" },
        util: { log: () => undefined },
      },
      snapshot: { attachments: [], attachmentStatusBySlotId: {}, ready: true },
      startupProbe: { status: "wanted" },
    } as unknown as DocumentStoreState;
    const generation = captureDocumentStoreSyncGeneration(state, doc);
    if (!generation) {
      throw new Error("expected a live document-store generation");
    }

    await deleteUpstreamDeletedDocument(
      state,
      generation,
      record,
      "remote-orphan",
    );

    const preserved = await sqlDocumentsPersistence.loadDocument(
      execSql,
      "orphan-doc",
    );
    expect(preserved).toMatchObject({
      containerId: null,
      documentId: "remote-orphan",
      syncFailureCode: "remotely_purged",
    });
    const pendingRows = await execSql(
      `SELECT COUNT(*) AS n FROM ${QUEUED_UPDATES_SQL}
       WHERE app_kind = 'documents' AND local_id = ?`,
      ["orphan-doc"],
    );
    expect(Number(Reflect.get(pendingRows[0] ?? {}, "n") ?? -1)).toBe(1);
  } finally {
    close();
  }
});

// The teardown race: a terminal handler queued behind a teardown mutation
// must observe the invalidated generation INSIDE the serialized mutation and
// record nothing — never resurrect the failure row the teardown deleted.
test("a stale terminal handler cannot recreate a deleted failure row", async () => {
  const { close, execSql } = await createTestExecSql("stale-terminal-handler");
  const records = new DocumentRecordRepository(execSql);
  try {
    await seedStoredDocument(execSql, "torn-down-doc");
    const doc = {} as unknown as DocumentState;
    const resolveProjectionUserKey = () => null;
    const state = {
      doc,
      localId: "torn-down-doc",
      resolveProjectionUserKey,
      runtime: {
        infra: { execSql },
        state: { containerId: null, domainScope: "scope" },
        util: { log: () => undefined },
      },
    } as unknown as DocumentStoreState;
    const generation = captureDocumentStoreSyncGeneration(state, doc);
    if (!generation) {
      throw new Error("expected a live document-store generation");
    }
    const handler = documentTerminalSubmitFailureHandler(state, generation);

    // Hold the serialized mutation as the "teardown": clear failure rows and
    // invalidate the generation while the handler queues behind it.
    let releaseTeardown = () => {};
    const teardownHeld = new Promise<void>((resolve) => {
      releaseTeardown = resolve;
    });
    const teardown = runSerializedSqlMutation(execSql, async (locked) => {
      await new DocumentRecordRepository(locked).clearDocumentSyncFailure({
        appKind: "documents",
        localId: "torn-down-doc",
      });
      (state as { doc: unknown }).doc = null;
      await teardownHeld;
    });
    const queuedHandler = handler({ message: "terminal", status: 500 });
    releaseTeardown();
    await teardown;
    await queuedHandler;

    expect(await records.hasRecordedTerminalSyncFailures()).toBe(false);
  } finally {
    close();
  }
});

// The real deletion path: a terminal handler racing the authoritative
// deletion queues behind its mutation, observes the in-mutation store
// invalidation, and records nothing.
test("a handler racing authoritative deletion records nothing", async () => {
  const { close, execSql } = await createTestExecSql("deletion-handler-race");
  const records = new DocumentRecordRepository(execSql);
  try {
    await sqlDocumentsPersistence.ensureSchema(execSql);
    await sqlDocumentsPersistence.saveDocument(
      execSql,
      {
        accessEpoch: 1,
        accessStateHash: null,
        containerId: "tombstoned-container",
        documentId: "remote-race",
        documentKind: "note",
        id: "race-doc",
        snapshotEndVersion: "",
        text: "queued edit",
        title: "queued edit",
      },
      { updatedAt: "2026-07-23T14:19:12.658Z" },
    );
    const record = await sqlDocumentsPersistence.loadDocument(
      execSql,
      "race-doc",
    );
    if (!record) {
      throw new Error("expected seeded document record");
    }

    const doc = {} as unknown as DocumentState;
    const resolveProjectionUserKey = () => null;
    const state = {
      doc,
      listeners: new Set(),
      localId: "race-doc",
      localWriteGeneration: 0,
      locallyAcceptedUpdateIds: new Set(),
      persistence: sqlDocumentsPersistence,
      record,
      resolveProjectionUserKey,
      runtime: {
        deleteDocumentPlacements,
        infra: { documentProjectors: null, execSql },
        state: { containerId: null, domainScope: "scope" },
        util: { log: () => undefined },
      },
      snapshot: { attachments: [], attachmentStatusBySlotId: {} },
      startupProbe: { status: "wanted" },
    } as unknown as DocumentStoreState;
    const generation = captureDocumentStoreSyncGeneration(state, doc);
    if (!generation) {
      throw new Error("expected a live document-store generation");
    }
    const handler = documentTerminalSubmitFailureHandler(state, generation);

    const deletion = deleteUpstreamDeletedDocument(
      state,
      generation,
      record,
      "remote-race",
    );
    const racingHandler = handler({ message: "terminal", status: 500 });
    await deletion;
    await racingHandler;

    expect(await records.hasRecordedTerminalSyncFailures()).toBe(false);
    expect(
      await sqlDocumentsPersistence.loadDocument(execSql, "race-doc"),
    ).toBeFalsy();
  } finally {
    close();
  }
});
