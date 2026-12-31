import { expect, test } from "bun:test";
import { db, getDefaultApiDatabaseKind } from "@tearleads/api-shared/postgres";
import {
  DOCUMENT_CONCURRENCY_TIMEOUT_MS,
  lockFrontierAndInsertUncommittedUpdate,
  runBlockedBehindPostgresLock,
  setupDocumentWithSignedUpdate,
} from "../../../../test/helpers/documents/concurrencyFixtures";
import { registeredRootDocument } from "../../../../test/helpers/keyingWriterProjectionKit";
import { holdPostgresLock } from "../../../../test/helpers/postgresConcurrency";
import { readDocumentUpdateUpperBound } from "../../../documents/documentUpdateStore";
import { lockSyncDocumentPullWatermark } from "../../../workflows/documents/mutations/syncWriteFrontier";

const databaseKind = getDefaultApiDatabaseKind();

test.skipIf(databaseKind !== "postgres")(
  "a paginated pull watermark waits for an in-flight lower update sequence",
  async () => {
    const { created, owner, update, updateId } =
      await setupDocumentWithSignedUpdate();

    const capturedUpperBound = await runBlockedBehindPostgresLock({
      acquire: async (tx) => {
        await lockFrontierAndInsertUncommittedUpdate({
          documentId: created.id,
          owner,
          tx,
          update,
          updateId,
        });
      },
      run: () =>
        db.transaction(async (tx) => {
          await lockSyncDocumentPullWatermark({ documentId: created.id, tx });
          return readDocumentUpdateUpperBound(tx, created.id);
        }),
    });
    expect(capturedUpperBound?.id).toBe(updateId);
  },
  DOCUMENT_CONCURRENCY_TIMEOUT_MS,
);

test.skipIf(databaseKind !== "postgres")(
  "concurrent paginated pull watermark readers share the document head",
  async () => {
    const { created } = await registeredRootDocument();
    const holder = await holdPostgresLock((tx) =>
      lockSyncDocumentPullWatermark({ documentId: created.id, tx }),
    );
    let secondReaderCompleted = false;
    const secondReader = db.transaction(async (tx) => {
      await lockSyncDocumentPullWatermark({ documentId: created.id, tx });
      secondReaderCompleted = true;
    });

    try {
      await Promise.race([
        secondReader,
        Bun.sleep(2_000).then(() => {
          if (!secondReaderCompleted) {
            throw new Error("A pull watermark reader blocked another reader");
          }
        }),
      ]);
    } finally {
      await holder.release();
      await secondReader;
    }
    expect(secondReaderCompleted).toBe(true);
  },
  DOCUMENT_CONCURRENCY_TIMEOUT_MS,
);
