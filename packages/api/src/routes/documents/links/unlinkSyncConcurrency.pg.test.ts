import { expect, test } from "bun:test";
import { getDefaultApiDatabaseKind } from "@tearleads/api-shared/postgres";
import { DOCUMENT_SYNC_ERROR_CODES } from "@tearleads/validators/response";
import { DOCUMENT_CONCURRENCY_TIMEOUT_MS } from "../../../../test/helpers/documents/concurrencyFixtures";
import { withDocumentMutationArtifacts } from "../../../../test/helpers/documents/documentAcknowledgementFixture";
import {
  buildDocumentLinkRequest,
  buildDocumentUnlinkRequest,
  commitDocumentLinkSet,
  rootDocumentWithChild,
} from "../../../../test/helpers/documents/documentLinkMutation";
import {
  expectStoredUpdateAbsent,
  postDocumentRoute,
  readStoredAccessManifestHeadHash,
} from "../../../../test/helpers/documents/routeFixtures";
import { createSignedDocumentSyncRequest } from "../../../../test/helpers/documentUpdateRequests";
import { queueBehindAccessManifestHead } from "../../../../test/helpers/postgresConcurrency";

test.skipIf(getDefaultApiDatabaseKind() !== "postgres")(
  "a document write queued behind an unlink fails stale",
  async () => {
    const {
      child,
      createdDocument: created,
      owner,
      root,
    } = await rootDocumentWithChild();
    const linkRequest = await buildDocumentLinkRequest({
      child,
      createdDocument: created,
      owner,
      root,
    });
    const linked = await commitDocumentLinkSet({
      documentId: created.id,
      operation: "link",
      owner,
      request: linkRequest,
    });

    const { request: writeRequest, updateId } =
      await createSignedDocumentSyncRequest({
        created: withDocumentMutationArtifacts(linkRequest, {
          ...linked,
          createdAt: created.createdAt,
        }),
        owner,
        root,
      });
    const unlinkRequest = await buildDocumentUnlinkRequest({
      child,
      linkedDocument: withDocumentMutationArtifacts(linkRequest, linked),
      owner,
      root,
    });

    const [unlinkResponse, writeResponse] = await queueBehindAccessManifestHead(
      {
        objectId: created.id,
        objectKind: "document",
        requests: [
          () =>
            postDocumentRoute(owner.token, created.id, "unlink", unlinkRequest),
          () =>
            postDocumentRoute(owner.token, created.id, "sync", writeRequest),
        ],
      },
    );
    expect(unlinkResponse?.status).toBe(200);
    expect(writeResponse?.status).toBe(409);
    expect(await writeResponse?.json()).toEqual({
      code: DOCUMENT_SYNC_ERROR_CODES.stateStale,
      error: "Document manifest is stale",
    });

    await expectStoredUpdateAbsent(updateId);
    expect(await readStoredAccessManifestHeadHash("document", created.id)).toBe(
      unlinkRequest.expectedManifestHash,
    );
  },
  DOCUMENT_CONCURRENCY_TIMEOUT_MS,
);
