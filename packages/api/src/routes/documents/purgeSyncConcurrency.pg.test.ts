import { expect, test } from "bun:test";
import { db, getDefaultApiDatabaseKind } from "@tearleads/api-shared/postgres";
import {
  accessManifestHeads,
  documents,
  documentUpdates,
} from "@tearleads/api-shared/schema";
import { DOCUMENT_SYNC_ERROR_CODES } from "@tearleads/validators/response";
import { and, eq } from "drizzle-orm";
import { postJson } from "../../../test/helpers/containerMutationRoutes";
import { buildDocumentPurgeRequest } from "../../../test/helpers/documentPurge";
import { createSignedDocumentSyncRequest } from "../../../test/helpers/documentUpdateRequests";
import {
  bootstrapRoot,
  createDocument,
} from "../../../test/helpers/keyingWriterProjectionKit";
import { queueBehindAccessManifestHead } from "../../../test/helpers/postgresConcurrency";
import { registeredUser } from "../../../test/helpers/registerUser";

const concurrencyTimeoutMs = 30_000;

test.skipIf(getDefaultApiDatabaseKind() !== "postgres")(
  "a document write queued behind a purge fails without orphans",
  async () => {
    const owner = await registeredUser();
    const root = await bootstrapRoot(owner);
    const created = await createDocument({ owner, root });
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
        () =>
          postJson({
            path: `/documents/${created.id}/purge`,
            request: purgeRequest,
            token: owner.token,
          }),
        () =>
          postJson({
            path: `/documents/${created.id}/sync`,
            request: writeRequest,
            token: owner.token,
          }),
      ],
    });
    expect(purgeResponse?.status).toBe(200);
    expect(writeResponse?.status).toBe(409);
    expect(await writeResponse?.json()).toEqual({
      code: DOCUMENT_SYNC_ERROR_CODES.conflict,
      error: "Document link-set manifest head missing",
    });

    const [documentRows, updateRows, headRows] = await Promise.all([
      db
        .select({ id: documents.id })
        .from(documents)
        .where(eq(documents.id, created.id)),
      db
        .select({ id: documentUpdates.id })
        .from(documentUpdates)
        .where(eq(documentUpdates.id, updateId)),
      db
        .select({ id: accessManifestHeads.id })
        .from(accessManifestHeads)
        .where(
          and(
            eq(accessManifestHeads.objectKind, "document"),
            eq(accessManifestHeads.objectId, created.id),
          ),
        ),
    ]);
    expect(documentRows).toHaveLength(0);
    expect(updateRows).toHaveLength(0);
    expect(headRows).toHaveLength(0);
  },
  concurrencyTimeoutMs,
);
