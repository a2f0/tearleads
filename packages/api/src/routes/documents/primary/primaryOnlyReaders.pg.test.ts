import { expect, test } from "bun:test";
import { withPrimaryOnlyDatabase } from "../../../../test/helpers/documents/primaryOnlyFixtures";
import { createSignedDocumentSyncRequest } from "../../../../test/helpers/documentUpdateRequests";
import { registeredRootDocument } from "../../../../test/helpers/keyingWriterProjectionKit";
import {
  commitLsnEvents,
  traceSyncQueries,
} from "../../../../test/helpers/syncQueryTrace";
import { getDocumentContentKeyBundle } from "../../../access/read/documentContentKeyStore";
import {
  listMissingDocumentUpdatePage,
  readDocumentUpdateSequenceUpperBound,
} from "../../../documents/documentUpdateStore";
import { runDocumentSyncWorkflow } from "../../../workflows/documents/mutations/syncDocument";
import { listMissingSyncUpdatesForResponse } from "../../../workflows/documents/mutations/syncPullResponse";

const { API_DATABASE } = process.env;
const pgTest = test.skipIf(API_DATABASE !== "postgres");

pgTest(
  "primary-only direct page and response readers retain committed updates",
  () =>
    withPrimaryOnlyDatabase(async (primaryDb) => {
      const { created: document, owner, root } = await registeredRootDocument();
      const sync = await createSignedDocumentSyncRequest({
        owner,
        root,
        created: document,
      });
      await runDocumentSyncWorkflow(
        primaryDb,
        {
          documentId: document.id,
          fingerprint: owner.fingerprint,
          userId: owner.userId,
          request: sync.request,
        },
        "primary-only-reader-test",
      );
      const contentKeyBundle = await getDocumentContentKeyBundle(
        document.id,
        document.contentKeyEpoch,
        primaryDb,
      );
      if (!contentKeyBundle)
        throw new Error("Expected stored content-key bundle");
      const input = {
        documentId: document.id,
        localVersionVector: null,
        minLsn: "FFFFFFFF/FFFFFFFF",
      };
      const { events, result } = await traceSyncQueries(
        primaryDb,
        async (database) => {
          const upperBoundSequence = await readDocumentUpdateSequenceUpperBound(
            database,
            document.id,
          );
          const page = await listMissingDocumentUpdatePage(database, {
            ...input,
            afterSequence: 0,
            upperBoundSequence,
            maxUpdates: 64,
            maxSerializedBytes: 100_000,
          });
          const response = await listMissingSyncUpdatesForResponse({
            contentKeyBundle,
            documentId: document.id,
            executor: database,
            pullPagePlan: {
              afterSequence: 0,
              upperBoundSequence,
              upperBoundUpdateCount: 1,
              upperBoundUpdateId: sync.updateId,
            },
            request: {
              ...sync.request,
              outgoingUpdates: [],
            },
          });
          return { page, response };
        },
      );
      expect(result.page.updates.map(({ id }) => id)).toEqual([sync.updateId]);
      expect(result.response.entries.map(({ update }) => update.id)).toEqual([
        sync.updateId,
      ]);
      expect(commitLsnEvents(events)).toEqual([]);
    }),
);
