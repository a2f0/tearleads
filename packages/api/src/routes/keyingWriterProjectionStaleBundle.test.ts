import { expect, test } from "bun:test";
import {
  buildHealedContentKeyBundle,
  getWriterProjection,
  postDocumentSync,
  shareAndRevokeRoot,
} from "../../test/helpers/blobs/staleBundleHealKit";
import { registeredRootDocument } from "../../test/helpers/keyingWriterProjectionKit";
import {
  buildHealedDocumentSyncRequest,
  commitSignedDocumentUpdate,
  expectDocumentSyncResponse,
  postReadOnlyDocumentSync,
} from "../../test/helpers/routes/writerProjectionFixtures";
import { expectServedDocumentProjection } from "../../test/helpers/servedWriterProjection";

// Reproduces the sync deadlock seen when a share/revoke on a container (e.g.
// the Explorer sharing tab on root) rotates the container key epoch while a
// pre-existing document's stored content-key bundle still wraps to the
// pre-revoke epoch. The server cannot re-wrap the content key (only a client
// holding the plaintext key can), so it must NOT answer with a blanket 409:
// that would also withhold the current KEK targets the healing client needs,
// leaving queued writes permanently stuck. Instead the projection serves the
// stale bundle marked contentKeyBundleStale alongside the CURRENT targets,
// read-only pulls stay served against the stored bundle, and a write-bearing
// sync heals the document by carrying a re-wrapped bundle at the next
// content-key epoch (see keyingWriterProjectionStaleBundleHeal.test.ts for
// the epoch-advance invariants).

test("POST /documents/writer-projections/query serves the stale bundle with current targets after a revoke rotates the container key epoch", async () => {
  // Document exists before any access change, like a system folder's metadata
  // document. Its content-key bundle is born wrapping to the current root epoch.
  const { created, owner, root } = await registeredRootDocument();

  const beforeShare = await getWriterProjection(owner, created.id);
  expect(beforeShare.response.status).toBe(200);

  const { revokedKek } = await shareAndRevokeRoot({ owner, root });

  // The projection cannot carry the content key forward across the key-epoch
  // rotation, but it must not 409: a writer that spans the rotation needs the
  // stale bundle AND the current targets in one self-consistent response to
  // heal the document.
  const staleProjection = await expectServedDocumentProjection(
    created.id,
    owner.token,
  );
  expect(staleProjection.contentKeyBundleStale).toBe(true);
  expect(staleProjection.contentKeyBundle.contentKeyEpoch).toBe(
    created.contentKeyEpoch,
  );
  expect(staleProjection.contentKeyBundle.targetHash).toBe(created.targetHash);
  expect(staleProjection.documentKekTargets.documentKeyTargetHash).not.toBe(
    created.targetHash,
  );
  expect(staleProjection.documentKekTargets.linkedContainerKeyEpochIds).toEqual(
    [revokedKek.containerKeyEpochId],
  );
}, 10_000);

test("read-only document sync pulls stay served against the stored bundle while it is stale", async () => {
  const { created, owner, root } = await registeredRootDocument();

  // Commit one update before the rotation so the stale-state pull has
  // something to serve.
  const preRevokeSync = await commitSignedDocumentUpdate({
    created,
    owner,
    root,
  });

  await shareAndRevokeRoot({ owner, root });

  // A reader synced to the stale state pulls with the stale expectations and
  // is still served the committed updates.
  const readOnly = await expectDocumentSyncResponse(
    await postReadOnlyDocumentSync(owner, created.id, created),
  );
  expect(readOnly.updates.map((update) => update.id)).toContain(
    preRevokeSync.updateId,
  );
  expect(readOnly.pullPage).toMatchObject({
    hasMore: false,
    nextCursor: null,
  });
}, 10_000);

test("a write-bearing sync heals the stale bundle at the next content-key epoch", async () => {
  const { created, owner, root } = await registeredRootDocument();

  const { revokedKek, revokedManifest } = await shareAndRevokeRoot({
    owner,
    root,
  });

  // The healing writer re-wraps the content key to the current targets at the
  // next epoch and carries the bundle with its queued update — exactly what
  // the client sync workflow submits after seeing contentKeyBundleStale.
  const healedBundle = await buildHealedContentKeyBundle({
    created,
    owner,
    revokedKek,
    revokedManifestHash: revokedManifest.manifestHash,
  });
  const healingSync = await buildHealedDocumentSyncRequest({
    contentKeyBundle: healedBundle,
    created,
    owner,
    revokedKek,
    revokedManifest,
  });
  const healed = await expectDocumentSyncResponse(
    await postDocumentSync(owner, created.id, healingSync.request),
  );
  expect(healed.acceptedOutgoingUpdateIds).toContain(healingSync.updateId);

  // The document is healed for everyone: the projection is current again and
  // no longer flags the bundle.
  const healedProjection = await expectServedDocumentProjection(
    created.id,
    owner.token,
  );
  expect(healedProjection.contentKeyBundleStale).toBeUndefined();
  expect(healedProjection.contentKeyBundle.contentKeyEpoch).toBe(
    healedBundle.contentKeyEpoch,
  );
  expect(healedProjection.contentKeyBundle.targetHash).toBe(
    healedBundle.targetHash,
  );
  expect(healedProjection.documentKekTargets.documentKeyTargetHash).toBe(
    healedBundle.targetHash,
  );
});
