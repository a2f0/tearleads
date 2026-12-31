import { expect, test } from "bun:test";
import { getDefaultApiDatabaseKind } from "@tearleads/api-shared/postgres";
import { computeWriteHeaderHash } from "@tearleads/crypto";
import type { DocumentSyncResponse } from "@tearleads/validators/response";
import {
  DOCUMENT_CONCURRENCY_TIMEOUT_MS,
  lockFrontierAndInsertUncommittedUpdate,
  runBlockedBehindPostgresLock,
  setupDocumentWithSignedUpdate,
} from "../../../../test/helpers/documents/concurrencyFixtures";
import { buildDocumentPullSyncRequest } from "../../../../test/helpers/documents/pullQueryFixtures";
import { postDocumentRoute } from "../../../../test/helpers/documents/routeFixtures";
import { storeDocumentContentWriteHeader } from "../../../access/write/documentContentKeyStore";
import { insertDocumentUpdateSpans } from "../../../documents/documentUpdateSpans";
import { readWriteHeader } from "../../../workflows/documents/mutations/shared/records";

const databaseKind = getDefaultApiDatabaseKind();

// A processed cursor outlives the pull that set it, so the pull's upper bound
// must never name a position past an update still being written: the reader
// would then skip that update for good once it commits.
test.skipIf(databaseKind !== "postgres")(
  "a pull's processed position never passes an update committed during it",
  async () => {
    const { created, owner, update, updateId } =
      await setupDocumentWithSignedUpdate();

    const response = await runBlockedBehindPostgresLock({
      acquire: async (tx) => {
        const currentTargets = await lockFrontierAndInsertUncommittedUpdate({
          documentId: created.id,
          owner,
          tx,
          update,
          updateId,
        });
        // The rest of what a commit writes with the row, so the pull can serve
        // it once this transaction commits.
        await insertDocumentUpdateSpans(tx, {
          documentId: created.id,
          updates: [update],
        });
        const header = readWriteHeader(update.writeHeader, "write header");
        await storeDocumentContentWriteHeader(
          {
            authorizationTargets: currentTargets.targets,
            documentId: created.id,
            header,
            headerHash: await computeWriteHeaderHash(header),
            updateId,
          },
          tx,
        );
      },
      run: () =>
        postDocumentRoute(
          owner.token,
          created.id,
          "sync",
          buildDocumentPullSyncRequest(created),
        ),
    });
    expect(response.status).toBe(200);
    const body = (await response.json()) as DocumentSyncResponse;
    expect(body.pullPage.throughUpdateId).toBe(updateId);
    expect(body.updates.map(({ id }) => id)).toContain(updateId);
  },
  DOCUMENT_CONCURRENCY_TIMEOUT_MS,
);
