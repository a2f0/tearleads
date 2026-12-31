import { expect, test } from "bun:test";
import { db, getDefaultApiDatabaseKind } from "@tearleads/api-shared/postgres";
import { attachmentBindings } from "@tearleads/api-shared/schema";
import { eq } from "drizzle-orm";
import {
  bindForTest,
  buildBind,
  stageBlob,
} from "../../../../test/helpers/blobs/blobAttachmentKit";
import { DOCUMENT_CONCURRENCY_TIMEOUT_MS } from "../../../../test/helpers/documents/concurrencyFixtures";
import {
  buildDocumentLinkRequest,
  rootDocumentWithChild,
} from "../../../../test/helpers/documents/documentLinkMutation";
import {
  postDocumentRoute,
  readStoredAccessManifestHeadHash,
} from "../../../../test/helpers/documents/routeFixtures";
import { queueBehindAccessManifestHead } from "../../../../test/helpers/postgresConcurrency";
import { BlobMutationError } from "../../../services/blobs/blobMutations";

async function fixture() {
  const {
    child,
    createdDocument: document,
    owner,
    root,
  } = await rootDocumentWithChild();
  const blobId = crypto.randomUUID();
  const stagedBlob = await stageBlob(owner, blobId);
  const { request: bind } = await buildBind({
    blobId,
    document,
    owner,
    root,
    stagedBlob,
  });
  const link = await buildDocumentLinkRequest({
    child,
    createdDocument: document,
    owner,
    root,
  });
  return {
    document,
    link,
    bind: async () => {
      // Use the same object-store runtime that staged the ciphertext. The link
      // route shares the real database and the document-head transaction locks.
      try {
        await bindForTest({ blobId, owner, request: bind });
        return Response.json({}, { status: 200 });
      } catch (error) {
        if (!(error instanceof BlobMutationError)) throw error;
        return Response.json(
          { error: error.message },
          { status: error.status },
        );
      }
    },
    linkDocument: () =>
      postDocumentRoute(owner.token, document.id, "link", link),
  };
}

for (const first of ["bind", "link"] as const) {
  test.skipIf(getDefaultApiDatabaseKind() !== "postgres")(
    `${first} wins the attachment/link race without exposing an unwrapped binding`,
    async () => {
      const input = await fixture();
      const responses = await queueBehindAccessManifestHead({
        objectId: input.document.id,
        objectKind: "document",
        requests:
          first === "bind"
            ? [input.bind, input.linkDocument]
            : [input.linkDocument, input.bind],
      });
      expect({
        status: responses[0]?.status,
        body: await responses[0]?.json(),
      }).toMatchObject({ status: 200 });
      expect({
        status: responses[1]?.status,
        body: await responses[1]?.json(),
      }).toMatchObject({ status: 409 });
      expect(
        await readStoredAccessManifestHeadHash("document", input.document.id),
      ).toBe(
        first === "link"
          ? input.link.expectedManifestHash
          : input.document.manifestHash,
      );
      const bindings = await db
        .select()
        .from(attachmentBindings)
        .where(eq(attachmentBindings.documentId, input.document.id));
      expect(bindings).toHaveLength(first === "bind" ? 1 : 0);
    },
    DOCUMENT_CONCURRENCY_TIMEOUT_MS,
  );
}
