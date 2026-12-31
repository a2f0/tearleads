import { expect, test } from "bun:test";
import { isDocumentSyncResponse } from "@tearleads/validators/response";
import {
  bindAttachmentForSession,
  createStagedBindScenario,
  loadDocumentBindingsAndUpdates,
} from "../../../test/helpers/blobs/bindTestFixtures";
import { postJson } from "../../../test/helpers/containers/containerMutationRoutes";
import { createFirstUpdateSyncRequest } from "../../../test/helpers/documentUpdateRequests";
import { createChildContainer } from "../../../test/helpers/keyingWriterProjectionChild";
import { asVerifiedContainerManifest } from "../../../test/helpers/keyingWriterProjectionKit";
import { BlobMutationError } from "./blobMutations";

/**
 * The statuses on which the SDK's carrying bind binds again without its
 * document sync and leaves the queued row to sync alone
 * (`classifyBindRefusal` in the client SDK's blob upload workflow).
 */
const CLIENT_FALLBACK_STATUSES = [400, 403, 404, 409];

const SESSION_ID = "bind-carried-sync-paths-test";

/**
 * A document linked to its root, a sibling container under the same root,
 * and a staged bind whose own authorizing path is the root alone.
 */
async function bindOutsideAncestorFixture() {
  const scenario = await createStagedBindScenario();
  const sibling = asVerifiedContainerManifest(
    (
      await createChildContainer({
        parent: scenario.root,
        signer: scenario.owner,
      })
    ).accessManifest,
  );
  return {
    ...scenario,
    rootRef: {
      containerId: scenario.root.kekState.containerId,
      manifestHash: scenario.root.bundle.manifestHash,
    },
    siblingRef: {
      containerId: sibling.state.containerId,
      manifestHash: sibling.manifestHash,
    },
  };
}

// A valid authorizing path ends at a linked container, so every ancestor it
// names is already in the bind's lock plan through the linked heads' ancestor
// closure. The only carried path that names a head outside the bind's own
// path therefore cites a container the document is not linked under. The bind
// locks it ahead of the blob rows (so `requireHeldHeads` admits the carried
// write), the carried sync's own verification refuses it, and the whole bind
// rolls back with a status the client answers with a plain bind.
test("a carried sync citing a container outside the bind's path refuses cleanly and its row still commits alone", async () => {
  const fixture = await bindOutsideAncestorFixture();
  const carried = await createFirstUpdateSyncRequest({
    authorizingContainerPathRefs: [
      [fixture.rootRef],
      [fixture.rootRef, fixture.siblingRef],
    ],
    document: fixture.document,
    owner: fixture.owner,
    root: fixture.root,
  });

  const failure = await bindAttachmentForSession(
    fixture.owner,
    fixture.blobId,
    { ...fixture.request, documentSync: carried.request },
    SESSION_ID,
  ).catch((error: unknown) => error);

  expect(failure).toBeInstanceOf(BlobMutationError);
  // The carried write reached its own verification: every head it names was
  // held, so the bind's lock plan covered the extra container.
  expect(failure).toMatchObject({
    message: "write header authorizing path is outside the signed target scope",
    status: 400,
  });
  expect(CLIENT_FALLBACK_STATUSES).toContain(
    (failure as BlobMutationError).status,
  );
  expect(await loadDocumentBindingsAndUpdates(fixture.document.id)).toEqual({
    bindingBlobIds: [],
    updateIds: [],
  });

  // The client's fallback: the same bind without the carried sync...
  const plain = await bindAttachmentForSession(
    fixture.owner,
    fixture.blobId,
    fixture.request,
    SESSION_ID,
  );
  expect(plain.documentSync).toBeUndefined();

  // ...then the still-queued row syncs on its own under its original id,
  // re-signed against the paths a plain sync cites.
  const alone = await createFirstUpdateSyncRequest({
    document: fixture.document,
    owner: fixture.owner,
    root: fixture.root,
    updateId: carried.id,
  });
  const response = await postJson({
    path: `/documents/${fixture.document.id}/sync`,
    request: alone.request,
    token: fixture.owner.token,
  });
  expect(response.status).toBe(200);
  const synced: unknown = await response.json();
  expect(isDocumentSyncResponse(synced)).toBe(true);
  expect(synced).toMatchObject({ acceptedOutgoingUpdateIds: [carried.id] });
  expect(await loadDocumentBindingsAndUpdates(fixture.document.id)).toEqual({
    bindingBlobIds: [fixture.blobId],
    updateIds: [carried.id],
  });
}, 30_000);
