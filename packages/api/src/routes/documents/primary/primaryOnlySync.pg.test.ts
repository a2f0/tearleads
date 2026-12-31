import { expect, test } from "bun:test";
import type { DocumentSyncResponse } from "@tearleads/validators/response";
import {
  traceSyncRouteOnDatabase,
  withPrimaryOnlyDatabase,
} from "../../../../test/helpers/documents/primaryOnlyFixtures";
import { createSignedDocumentSyncRequest } from "../../../../test/helpers/documentUpdateRequests";
import { registeredRootDocument } from "../../../../test/helpers/keyingWriterProjectionKit";
import { commitLsnEvents } from "../../../../test/helpers/syncQueryTrace";

const { API_DATABASE } = process.env;
const pgTest = test.skipIf(API_DATABASE !== "postgres");

pgTest(
  "primary-only sync ignores replica fences and returns no WAL checkpoint",
  () =>
    withPrimaryOnlyDatabase(async (primaryDb) => {
      const { created: document, owner, root } = await registeredRootDocument();
      const signed = await createSignedDocumentSyncRequest({
        owner,
        root,
        created: document,
      });
      const { events, result } = await traceSyncRouteOnDatabase({
        database: primaryDb,
        documentId: document.id,
        request: {
          ...signed.request,
          minLsn: "FFFFFFFF/FFFFFFFF",
          supportsPullPagination: true,
        },
        token: owner.token,
      });
      expect(result.status).toBe(200);
      const response = (await result.json()) as DocumentSyncResponse;
      expect(response).toMatchObject({
        commitLsn: "0/0",
        commitLsnMode: "untracked",
        acceptedOutgoingUpdateIds: [signed.updateId],
      });
      expect(events).toContainEqual({ kind: "committed" });
      expect(commitLsnEvents(events)).toEqual([]);
    }),
);
