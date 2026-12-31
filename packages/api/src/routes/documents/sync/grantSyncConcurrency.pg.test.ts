import { expect, test } from "bun:test";
import { getDefaultApiDatabaseKind } from "@tearleads/api-shared/postgres";
import { DOCUMENT_SYNC_ERROR_CODES } from "@tearleads/validators/response";
import { DOCUMENT_CONCURRENCY_TIMEOUT_MS } from "../../../../test/helpers/documents/concurrencyFixtures";
import {
  expectStoredUpdateAbsent,
  postContainerRoute,
  postDocumentRoute,
  readStoredAccessManifestHeadHash,
} from "../../../../test/helpers/documents/routeFixtures";
import { createSignedDocumentSyncRequest } from "../../../../test/helpers/documentUpdateRequests";
import {
  buildRootGrantRequest,
  registeredRootDocument,
} from "../../../../test/helpers/keyingWriterProjectionKit";
import { queueBehindAccessManifestHead } from "../../../../test/helpers/postgresConcurrency";
import { registeredUser } from "../../../../test/helpers/registerUser";

test.skipIf(getDefaultApiDatabaseKind() !== "postgres")(
  "a document write queued behind a grant fails stale",
  async () => {
    const { created, owner, root } = await registeredRootDocument();
    const member = await registeredUser();
    const { request: writeRequest, updateId } =
      await createSignedDocumentSyncRequest({ created, owner, root });
    const grantRequest = await buildRootGrantRequest({
      previous: root.bundle,
      previousKekState: root.kekState,
      recipient: member,
      signer: owner,
    });

    const [grantResponse, writeResponse] = await queueBehindAccessManifestHead({
      objectId: root.kekState.containerId,
      objectKind: "container",
      requests: [
        () =>
          postContainerRoute(
            owner.token,
            root.kekState.containerId,
            "share",
            grantRequest,
          ),
        () => postDocumentRoute(owner.token, created.id, "sync", writeRequest),
      ],
    });

    expect(grantResponse?.status).toBe(200);
    expect(writeResponse?.status).toBe(409);
    expect(await writeResponse?.json()).toEqual({
      code: DOCUMENT_SYNC_ERROR_CODES.stateStale,
      error: "authorizingContainerPathRefs[0][0] is stale",
    });

    await expectStoredUpdateAbsent(updateId);
    expect(
      await readStoredAccessManifestHeadHash(
        "container",
        root.kekState.containerId,
      ),
    ).toBe(grantRequest.expectedManifestHash);
  },
  DOCUMENT_CONCURRENCY_TIMEOUT_MS,
);
