import { expect, test } from "bun:test";
import { createTestExecSql } from "@tearleads/test-utils";
import { createEngineRuntimeShell } from "../../../../client/runtime/engineRuntimeShell";
import { DocumentSyncUpdateIsolationError } from "../../../../data/documents/shared/sync/documentSyncUpdateIsolation";
import { sqlDocumentsPersistence } from "../../../../data/persistence/documents/documentsPersistence";
import { DocumentRecordRepository } from "../../../../data/persistence/documents/records";
import { runSerializedSqlMutation } from "../../../../data/sqlite/sqlExec";
import type { DocumentState, DocumentStoreState } from "../state";
import { captureDocumentStoreSyncGeneration } from "./syncGeneration";
import { documentIncomingUpdateIsolationFailureHandler } from "./syncShared";

// Quarantines are recorded on the scope's `documents` row, which a syncing
// document store always has.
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

for (const runtimeKind of ["documents", "container-contents"] as const) {
  test.each(["success", "throw", "reject"])(
    `quarantine reaches the ${runtimeKind} SDK logger: %s`,
    async (result) => {
      const database = await createTestExecSql("quarantine-diagnostics");
      const records = new DocumentRecordRepository(database.execSql);
      const reported: unknown[] = [];
      const sdk = createEngineRuntimeShell({
        logger: {
          log: () => undefined,
          logError: (_message, error) => {
            reported.push(error);
            if (result === "throw")
              throw new Error("Diagnostic transport unavailable");
            if (result === "reject")
              return Promise.reject(
                new Error("Diagnostic transport unavailable"),
              );
            return undefined;
          },
        },
      });
      try {
        await seedStoredDocument(database.execSql, "private-local-document");
        const runtime =
          runtimeKind === "documents"
            ? sdk.documents.workflowRuntime()
            : sdk.containerContents
                .documentLinks()
                .documentRuntime("container");
        const state = {
          localId: "private-local-document",
          runtime: {
            ...runtime,
            infra: { ...runtime.infra, execSql: database.execSql },
          },
        } as unknown as DocumentStoreState;
        const failure = new DocumentSyncUpdateIsolationError({
          cause: new Error("private decrypted value"),
          stage: "loro_import",
          updateId: null,
          batchUpdateIds: ["private-update"],
        });
        await documentIncomingUpdateIsolationFailureHandler(state)(failure);
        await documentIncomingUpdateIsolationFailureHandler(state)(failure);
        expect(reported).toEqual([failure]);
        expect(await records.hasRecordedTerminalSyncFailures()).toBe(true);
      } finally {
        sdk.dispose();
        database.close();
      }
    },
  );
}

test("quarantine queued behind an identity teardown is neither recorded nor reported", async () => {
  const database = await createTestExecSql("stale-quarantine-diagnostics");
  const records = new DocumentRecordRepository(database.execSql);
  const reported: unknown[] = [];
  try {
    await seedStoredDocument(database.execSql, "old-identity-document");
    const doc = {} as DocumentState;
    const state = {
      doc,
      localId: "old-identity-document",
      runtime: {
        infra: { execSql: database.execSql },
        state: { domainScope: "old-identity" },
        util: {
          logError: (_message: unknown, error: unknown) => reported.push(error),
        },
      },
    } as unknown as DocumentStoreState;
    const generation = captureDocumentStoreSyncGeneration(state, doc);
    if (!generation) throw new Error("Expected a document generation");
    let release = () => {};
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const teardown = runSerializedSqlMutation(database.execSql, async () => {
      state.doc = null;
      await held;
    });
    const failure = new DocumentSyncUpdateIsolationError({
      cause: new Error("stale response"),
      stage: "decrypt",
      updateId: "old-identity-update",
    });
    const recording = documentIncomingUpdateIsolationFailureHandler(
      state,
      generation,
    )(failure);
    release();
    await teardown;
    await recording;
    expect(reported).toEqual([]);
    expect(await records.hasRecordedTerminalSyncFailures()).toBe(false);
  } finally {
    database.close();
  }
});
