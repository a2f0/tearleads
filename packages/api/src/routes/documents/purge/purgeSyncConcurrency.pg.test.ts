import { expect, test } from "bun:test";
import { getDefaultApiDatabaseKind } from "@tearleads/api-shared/postgres";
import { DOCUMENT_SYNC_ERROR_CODES } from "@tearleads/validators/response";
import { DOCUMENT_CONCURRENCY_TIMEOUT_MS } from "../../../../test/helpers/documents/concurrencyFixtures";
import { buildDocumentPurgeRequest } from "../../../../test/helpers/documents/documentPurge";
import {
  expectDocumentRowAbsent,
  expectStoredUpdateAbsent,
  postDocumentRoute,
  readStoredAccessManifestHeadHash,
} from "../../../../test/helpers/documents/routeFixtures";
import { createSignedDocumentSyncRequest } from "../../../../test/helpers/documentUpdateRequests";
import { registeredRootDocument } from "../../../../test/helpers/keyingWriterProjectionKit";
import { queueBehindAccessManifestHead } from "../../../../test/helpers/postgresConcurrency";

test.skipIf(getDefaultApiDatabaseKind() !== "postgres")(
  "a document write queued behind a purge fails without orphans",
  async () => {
    const { created, owner, root } = await registeredRootDocument();
    const { request: writeRequest, updateId } =
      await createSignedDocumentSyncRequest({ created, owner, root });
    const purgeRequest = await buildDocumentPurgeRequest({
      documentId: created.id,
      documentManifestHash: created.manifestHash,
      owner,
      root,
    });

    const [purgeResponse, writeResponse] = await queueBehindAccessManifestHead({
      objectId: created.id,
      objectKind: "document",
      requests: [
        () => postDocumentRoute(owner.token, created.id, "purge", purgeRequest),
        () => postDocumentRoute(owner.token, created.id, "sync", writeRequest),
      ],
    });
    expect(purgeResponse?.status).toBe(200);
    expect(writeResponse?.status).toBe(409);
    expect(await writeResponse?.json()).toEqual({
      code: DOCUMENT_SYNC_ERROR_CODES.conflict,
      error: "Document link-set manifest head missing",
    });

    await expectDocumentRowAbsent(created.id);
    await expectStoredUpdateAbsent(updateId);
    expect(
      await readStoredAccessManifestHeadHash("document", created.id),
    ).toBeUndefined();
  },
  DOCUMENT_CONCURRENCY_TIMEOUT_MS,
);
