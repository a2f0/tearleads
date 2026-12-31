import { expect, test } from "bun:test";
import {
  DOCUMENT_SYNC_CONTENT_KEY_EPOCH_AHEAD_ERROR_CODE,
  type DocumentDekLogResponse,
  isDocumentDekLogResponse,
} from "@tearleads/validators/response";
import {
  buildHealedContentKeyBundle,
  postDocumentSync,
  shareAndRevokeRoot,
} from "../../test/helpers/blobs/staleBundleHealKit";
import { contentKeyEnvelopeFixture } from "../../test/helpers/contentKeyEnvelope";
import { CONTENT_KEY_COMMITMENT_FIXTURE } from "../../test/helpers/documents/documentEnvelopeFixture";
import { registeredRootDocument } from "../../test/helpers/keyingWriterProjectionKit";
import {
  buildHealedDocumentSyncRequest,
  commitSignedDocumentUpdate,
  expectDocumentSyncResponse,
  postReadOnlyDocumentSync,
} from "../../test/helpers/routes/writerProjectionFixtures";
import { expectServedDocumentProjection } from "../../test/helpers/servedWriterProjection";
import { routeApp } from "../routeApp";

/** A losing concurrent healer's commitment differs from the winning epoch's. */
const LOSING_COMMITMENT = "f".repeat(64);

/** Creates a document with one committed epoch-1 update, rotates the root, and prepares its epoch-2 heal bundle. */
async function setupStaleDocumentWithHealBundle() {
  const { created, owner, root } = await registeredRootDocument();
  const preRevokeSync = await commitSignedDocumentUpdate({
    created,
    owner,
    root,
  });
  const { revokedKek, revokedManifest } = await shareAndRevokeRoot({
    owner,
    root,
  });
  const healedBundle = await buildHealedContentKeyBundle({
    created,
    owner,
    revokedKek,
    revokedManifestHash: revokedManifest.manifestHash,
  });
  return {
    created,
    healedBundle,
    owner,
    preRevokeSync,
    revokedKek,
    revokedManifest,
  };
}

// The epoch-advance invariants of the stale-bundle heal: opening a new epoch
// requires a signed bundle + DEK bridge/keyring, updates must commit to the
// new epoch's key, superseded stale reads receive a coded stale 409, retries
// of the winning heal are idempotent, and a losing concurrent healer receives
// a coded stale conflict. See keyingWriterProjectionStaleBundle.test.ts for
// projection and read tolerance.
test("a heal that advances the content-key epoch enforces signed bundle, commitment, idempotent retry, and losing-healer stale conflict", async () => {
  const { created, healedBundle, owner, revokedKek, revokedManifest } =
    await setupStaleDocumentWithHealBundle();
  const healedCommitment = healedBundle.contentKeyCommitment;

  // Opening a new epoch without its signed bundle or DEK bridge/keyring is
  // refused even when the targets match the current container KEKs.
  const unsignedHeal = await buildHealedDocumentSyncRequest({
    contentKeyBundle: healedBundle,
    contentKeyCommitment: healedCommitment,
    created,
    owner,
    revokedKek,
    revokedManifest,
  });
  const unsignedHealBundle = unsignedHeal.request.contentKeyBundle;
  if (!unsignedHealBundle) throw new Error("Expected heal contentKeyBundle");
  const unsignedHealResponse = await postDocumentSync(owner, created.id, {
    ...unsignedHeal.request,
    contentKeyBundle: {
      ...unsignedHealBundle,
      signedBundle: undefined,
    },
  });
  expect(unsignedHealResponse.status).toBe(400);
  expect(await unsignedHealResponse.json()).toMatchObject({
    code: DOCUMENT_SYNC_CONTENT_KEY_EPOCH_AHEAD_ERROR_CODE,
  });

  // An update encrypted under another key than the one the heal's bundle
  // commits to would be unreadable to every reader of the new epoch.
  const otherKeyHeal = await buildHealedDocumentSyncRequest({
    contentKeyBundle: healedBundle,
    contentKeyCommitment: CONTENT_KEY_COMMITMENT_FIXTURE,
    created,
    owner,
    revokedKek,
    revokedManifest,
  });
  const otherKeyResponse = await postDocumentSync(owner, created.id, {
    ...otherKeyHeal.request,
    contentKeyBundle: {
      ...unsignedHealBundle,
      contentKeyCommitment: healedCommitment,
    },
  });
  expect(otherKeyResponse.status).toBe(400);
  const otherKeyBody = await otherKeyResponse.json();
  expect(otherKeyBody.error).toBe(
    "Document update envelope does not commit to its epoch's content key",
  );
  expect(otherKeyBody.code).toBeUndefined();

  // The healing writer submits the signed epoch-2 bundle with an update
  // committed to epoch 2's content key.
  const winningHeal = await buildHealedDocumentSyncRequest({
    contentKeyBundle: healedBundle,
    contentKeyCommitment: healedCommitment,
    created,
    owner,
    revokedKek,
    revokedManifest,
  });
  const healed = await expectDocumentSyncResponse(
    await postDocumentSync(owner, created.id, winningHeal.request),
  );
  expect(healed.acceptedOutgoingUpdateIds).toEqual([winningHeal.updateId]);

  const healedProjection = await expectServedDocumentProjection(
    created.id,
    owner.token,
  );
  expect(healedProjection.contentKeyBundleStale).toBeUndefined();
  expect(healedProjection.contentKeyBundle.contentKeyEpoch).toBe(
    healedBundle.contentKeyEpoch,
  );
  expect(healedProjection.contentKeyBundle.contentKeyCommitment).toBe(
    healedCommitment,
  );

  // Once healed, the stale read tolerance must not pin pre-heal readers to
  // the superseded bundle: they get the coded stale 409, which routes them to
  // the healed projection.
  const supersededReadOnlyResponse = await postReadOnlyDocumentSync(
    owner,
    created.id,
    created,
  );
  expect(supersededReadOnlyResponse.status).toBe(409);
  expect((await supersededReadOnlyResponse.json()).code).toBe(
    "document_sync_state_stale",
  );

  // An idempotent retry of the successful heal (lost ack) is accepted.
  const retriedHealResponse = await postDocumentSync(
    owner,
    created.id,
    winningHeal.request,
  );
  expect(retriedHealResponse.status).toBe(200);

  // A concurrent healer that lost the race submits its OWN fresh key at the
  // now-occupied epoch. That conflict must be coded stale — the client's
  // retry path refetches the healed projection and resubmits against it —
  // never an uncoded terminal 409 that strands the loser's queued writes.
  const losingHeal = await buildHealedDocumentSyncRequest({
    contentKeyBundle: healedBundle,
    contentKeyCommitment: LOSING_COMMITMENT,
    created,
    owner,
    revokedKek,
    revokedManifest,
  });
  const losingHealBundle = losingHeal.request.contentKeyBundle;
  if (!losingHealBundle) throw new Error("Expected losing heal bundle");
  const losingHealResponse = await postDocumentSync(owner, created.id, {
    ...losingHeal.request,
    contentKeyBundle: {
      ...losingHealBundle,
      contentKeyCommitment: LOSING_COMMITMENT,
      targets: healedBundle.targets.map((target) => ({
        ...target,
        ...contentKeyEnvelopeFixture(
          "Document",
          `document-key:${created.id}:losing-healer`,
        ),
      })),
    },
  });
  expect(losingHealResponse.status).toBe(409);
  expect(await losingHealResponse.json()).toEqual({
    code: "document_sync_state_stale",
    error: "Document content-key bundle conflict",
  });
}, 20_000);

test("a heal advances the content-key epoch over committed history and preserves cold-pull and dek-log readback", async () => {
  const {
    created,
    healedBundle,
    owner,
    preRevokeSync,
    revokedKek,
    revokedManifest,
  } = await setupStaleDocumentWithHealBundle();
  const preRevokeUpdateIds = preRevokeSync.request.outgoingUpdates.map(
    (update) => update.id,
  );
  expect(preRevokeUpdateIds).toHaveLength(1);

  // Submit a heal: epoch 2 signedBundle + predecessorBridge + sealedKeyring +
  // an ordinary epoch-2 update.
  const healSync = await buildHealedDocumentSyncRequest({
    contentKeyBundle: healedBundle,
    contentKeyCommitment: healedBundle.contentKeyCommitment,
    created,
    owner,
    revokedKek,
    revokedManifest,
  });
  const healBody = await expectDocumentSyncResponse(
    await postDocumentSync(owner, created.id, healSync.request),
  );
  const healUpdateIds = healSync.request.outgoingUpdates.map(
    (update) => update.id,
  );
  expect(healBody.acceptedOutgoingUpdateIds).toEqual(healUpdateIds);

  // Cold pull returns both epoch-1 and epoch-2 updates plus epoch 1's bundle
  // so a fresh device can decrypt old-epoch history directly via the keyring.
  const coldPull = await expectDocumentSyncResponse(
    await postReadOnlyDocumentSync(owner, created.id, {
      contentKeyEpoch: healedBundle.contentKeyEpoch,
      manifestHash: healedBundle.linkSetManifestHash,
      targetHash: healedBundle.targetHash,
    }),
  );
  const pulledIds = coldPull.updates.map((update) => update.id);
  expect(pulledIds).toEqual(
    expect.arrayContaining([...preRevokeUpdateIds, ...healUpdateIds]),
  );
  expect(
    (coldPull.contentKeyBundles ?? []).map((bundle) => bundle.contentKeyEpoch),
  ).toContain(1);

  // Writer projection reflects epoch 2 and exposes its sealedKeyring.
  const healedProjection = await expectServedDocumentProjection(
    created.id,
    owner.token,
  );
  expect(healedProjection.contentKeyBundleStale).toBeUndefined();
  expect(healedProjection.contentKeyBundle.contentKeyEpoch).toBe(2);
  expect(healedProjection.contentKeyBundle.sealedKeyring).toEqual(
    healedBundle.sealedKeyring,
  );

  // GET /documents/:id/dek-log returns epochs [1, 2] with epoch 2's bridge.
  const dekLogResponse = await routeApp.request(
    `/documents/${created.id}/dek-log`,
    {
      method: "GET",
      headers: { Authorization: `Bearer ${owner.token}` },
    },
  );
  expect(dekLogResponse.status).toBe(200);
  const dekLogBody: unknown = await dekLogResponse.json();
  expect(isDocumentDekLogResponse(dekLogBody)).toBe(true);
  const dekLog = dekLogBody as DocumentDekLogResponse;
  expect(dekLog.epochs.map((epoch) => epoch.contentKeyEpoch)).toEqual([1, 2]);
  expect(dekLog.epochs[1]?.predecessorBridge).toEqual(
    healedBundle.predecessorBridge,
  );
}, 20_000);
