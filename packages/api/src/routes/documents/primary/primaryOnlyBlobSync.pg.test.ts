import { expect, test } from "bun:test";
import {
  blobAttachmentTestRuntime,
  buildBind,
  stageBlob,
} from "../../../../test/helpers/blobs/blobAttachmentKit";
import { withPrimaryOnlyDatabase } from "../../../../test/helpers/documents/primaryOnlyFixtures";
import { createFirstUpdateSyncRequest } from "../../../../test/helpers/documentUpdateRequests";
import { registeredRootDocument } from "../../../../test/helpers/keyingWriterProjectionKit";
import {
  commitLsnEvents,
  traceSyncQueries,
} from "../../../../test/helpers/syncQueryTrace";
import { bindBlobAttachment } from "../../../services/blobs/blobMutations";

const { API_DATABASE } = process.env;
const pgTest = test.skipIf(API_DATABASE !== "postgres");

pgTest(
  "primary-only blob carried sync returns the exact untracked checkpoint",
  () =>
    withPrimaryOnlyDatabase(async (primaryDb) => {
      const { created: document, owner, root } = await registeredRootDocument();
      const input = { owner, root, document };
      const blobId = crypto.randomUUID();
      const { request } = await buildBind({
        ...input,
        blobId,
        stagedBlob: await stageBlob(owner, blobId),
      });
      const sync = await createFirstUpdateSyncRequest(input);
      const { events, result } = await traceSyncQueries(primaryDb, (database) =>
        bindBlobAttachment(
          { ...blobAttachmentTestRuntime, db: database },
          {
            blobId,
            fingerprint: owner.fingerprint,
            userId: owner.userId,
            sessionId: "primary-only-sync-test",
            request: {
              ...request,
              documentSync: { ...sync.request, minLsn: "FFFFFFFF/FFFFFFFF" },
            },
          },
        ),
      );
      expect(result.documentSync).toEqual({
        acceptedOutgoingUpdateIds: [sync.id],
        commitLsn: "0/0",
        commitLsnMode: "untracked",
      });
      expect(commitLsnEvents(events)).toEqual([]);
      expect(events).toContainEqual({ kind: "committed" });
    }),
);
