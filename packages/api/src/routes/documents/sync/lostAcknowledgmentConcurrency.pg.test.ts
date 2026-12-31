import { expect, test } from "bun:test";
import { db, getDefaultApiDatabaseKind } from "@tearleads/api-shared/postgres";
import {
  documentContentWriteHeaders,
  documentUpdates,
} from "@tearleads/api-shared/schema";
import { isDocumentSyncResponse } from "@tearleads/validators/response";
import { eq } from "drizzle-orm";
import { DOCUMENT_CONCURRENCY_TIMEOUT_MS } from "../../../../test/helpers/documents/concurrencyFixtures";
import {
  listStoredDocumentUpdateIds,
  postDocumentRoute,
} from "../../../../test/helpers/documents/routeFixtures";
import { createSignedDocumentSyncRequest } from "../../../../test/helpers/documentUpdateRequests";
import { registeredRootDocument } from "../../../../test/helpers/keyingWriterProjectionKit";
import { queueBehindAccessManifestHead } from "../../../../test/helpers/postgresConcurrency";

test.skipIf(getDefaultApiDatabaseKind() !== "postgres")(
  "a retry racing a lost sync acknowledgment commits idempotently",
  async () => {
    const { created, owner, root } = await registeredRootDocument();
    const { request, updateId } = await createSignedDocumentSyncRequest({
      created,
      owner,
      root,
    });

    const responses = await queueBehindAccessManifestHead({
      objectId: created.id,
      objectKind: "document",
      requests: [
        () => postDocumentRoute(owner.token, created.id, "sync", request),
        () => postDocumentRoute(owner.token, created.id, "sync", request),
      ],
    });

    const [storedUpdates, storedRows, writeHeaders] = await Promise.all([
      listStoredDocumentUpdateIds(created.id),
      db
        .select({
          createdAt: documentUpdates.createdAt,
          id: documentUpdates.id,
        })
        .from(documentUpdates)
        .where(eq(documentUpdates.documentId, created.id)),
      db
        .select({ updateId: documentContentWriteHeaders.updateId })
        .from(documentContentWriteHeaders)
        .where(eq(documentContentWriteHeaders.documentId, created.id)),
    ]);
    expect(storedUpdates).toEqual([updateId]);
    expect(storedRows).toHaveLength(1);
    const storedRow = storedRows[0];
    if (!storedRow) {
      throw new Error("Expected stored document_updates row");
    }
    const storedCreatedAt = storedRow.createdAt.toISOString();
    expect(writeHeaders).toEqual([{ updateId }]);

    expect(responses).toHaveLength(2);
    for (const response of responses) {
      expect(response.status).toBe(200);
      const body = await response.json();
      expect(isDocumentSyncResponse(body)).toBe(true);
      if (!isDocumentSyncResponse(body)) {
        throw new Error("Expected a document sync response");
      }
      expect(body.acceptedOutgoingUpdateIds).toEqual([updateId]);
      expect(body.acceptedOutgoingUpdateCreatedAt).toEqual({
        [updateId]: storedCreatedAt,
      });
    }
  },
  DOCUMENT_CONCURRENCY_TIMEOUT_MS,
);
