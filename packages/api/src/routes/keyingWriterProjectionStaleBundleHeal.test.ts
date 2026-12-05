import { expect, test } from "bun:test";
import { createTestUser } from "@tearleads/test-utils";
import {
  DOCUMENT_SYNC_ERROR_CODES,
  type DocumentDekLogResponse,
  type DocumentSyncResponse,
  type DocumentWriterProjectionResponse,
  isDocumentDekLogResponse,
  isDocumentSyncResponse,
  isDocumentWriterProjectionResponse,
} from "@tearleads/validators/response";
import { authenticate } from "../../test/helpers/authenticate";
import { contentKeyEnvelopeFixture } from "../../test/helpers/contentKeyEnvelope";
import { CONTENT_KEY_COMMITMENT_FIXTURE } from "../../test/helpers/documentEnvelopeFixture";
import {
  createSignedAtomicRotationBaseline,
  createSignedDocumentSyncRequest,
} from "../../test/helpers/documentUpdateRequests";
import {
  bootstrapRoot,
  createDocument,
} from "../../test/helpers/keyingWriterProjectionKit";
import { registerUser } from "../../test/helpers/registerUser";
import {
  buildHealedContentKeyBundle,
  getWriterProjection,
  postDocumentSync,
  shareAndRevokeRoot,
} from "../../test/helpers/staleBundleHealKit";
import { routeApp } from "../routeApp";

/** A losing concurrent healer's commitment differs from the winning epoch's. */
const LOSING_COMMITMENT = "f".repeat(64);

// The epoch-advance invariants of the stale-bundle heal: a sync that installs a
// current-epoch redirect must anchor it with a NEWLY WRITTEN rotation baseline
// that dominates the whole committed frontier. Current readers can still
// decrypt retained old epochs through predecessor KEKs, but an under-covering
// baseline must never become the redirect head. See
// keyingWriterProjectionStaleBundle.test.ts for projection and read tolerance.
test("a heal that advances the content-key epoch must carry a newly written baseline covering the committed frontier", async () => {
  const owner = createTestUser();
  await registerUser(owner);
  await authenticate(owner);
  const root = await bootstrapRoot(owner);
  const created = await createDocument({ owner, root });

  // Commit one pre-rotation update so the committed frontier is non-empty.
  const preRevokeSync = await createSignedDocumentSyncRequest({
    created,
    owner,
    root,
  });
  const preRevokeResponse = await postDocumentSync(
    owner,
    created.id,
    preRevokeSync.request,
  );
  expect(preRevokeResponse.status).toBe(200);

  // Also commit a covering baseline at the CURRENT epoch, to later prove an
  // epoch advance cannot ride on a replay of it.
  const organizationId = String(
    Reflect.get(created.accessManifest.state, "organizationId"),
  );
  const preRevokeBaseline = await createSignedAtomicRotationBaseline({
    dependencyManifestHashes: [root.bundle.manifestHash],
    accessManifestHash: created.manifestHash,
    contentKeyEpoch: created.contentKeyEpoch,
    documentId: created.id,
    organizationId,
    owner,
    targetHash: created.targetHash,
  });
  const preRevokeBaselineResponse = await postDocumentSync(owner, created.id, {
    contentKeyEpoch: created.contentKeyEpoch,
    expectedLinkSetManifestHash: created.manifestHash,
    expectedTargetHash: created.targetHash,
    authorizingContainerPathRefs: [
      [
        {
          containerId: root.kekState.containerId,
          manifestHash: root.bundle.manifestHash,
        },
      ],
    ],
    localVersionVector: null,
    outgoingUpdates: preRevokeBaseline,
    supportsPullPagination: true,
  });
  expect(preRevokeBaselineResponse.status).toBe(200);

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
  const healedCommitment = healedBundle.contentKeyCommitment;
  const revokedRoot = { bundle: revokedManifest, kekState: revokedKek };
  const revokedPathRefs = [
    [
      {
        containerId: revokedKek.containerId,
        manifestHash: revokedManifest.manifestHash,
      },
    ],
  ];
  const healedRequestEnvelope = {
    contentKeyEpoch: healedBundle.contentKeyEpoch,
    expectedLinkSetManifestHash: healedBundle.linkSetManifestHash,
    expectedTargetHash: healedBundle.targetHash,
    contentKeyBundle: {
      contentKeyCommitment: healedCommitment,
      contentKeyEpoch: healedBundle.contentKeyEpoch,
      linkSetManifestHash: healedBundle.linkSetManifestHash,
      predecessorBridge: healedBundle.predecessorBridge,
      sealedKeyring: healedBundle.sealedKeyring,
      signedBundle: healedBundle.signedBundle,
      targetHash: healedBundle.targetHash,
      targets: healedBundle.targets,
    },
    authorizingContainerPathRefs: revokedPathRefs,
    localVersionVector: null,
    supportsPullPagination: true,
  };

  // Opening a new epoch without its signed bundle or DEK bridge/keyring is
  // refused even when the targets match the current container KEKs.
  const unsignedHeal = await createSignedDocumentSyncRequest({
    contentKeyCommitment: healedCommitment,
    contentKeyBundle: healedBundle,
    created,
    includeContentKeyBundle: true,
    owner,
    root: revokedRoot,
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

  // A baseline built by a device that never saw the committed update does not
  // dominate the frontier; the server refuses that too.
  const underCoveringHeal = await createSignedDocumentSyncRequest({
    contentKeyCommitment: healedCommitment,
    checkpoint: true,
    contentKeyBundle: healedBundle,
    created,
    includeContentKeyBundle: true,
    owner,
    root: revokedRoot,
  });
  const underCoveringResponse = await postDocumentSync(
    owner,
    created.id,
    underCoveringHeal.request,
  );
  expect(underCoveringResponse.status).toBe(409);
  expect(await underCoveringResponse.json()).toEqual({
    code: DOCUMENT_SYNC_ERROR_CODES.checkpointCoverageConflict,
    error:
      "Document content-key rotation baseline does not cover the committed frontier",
  });

  // A baseline whose source vector does not decode is a client error, never
  // a 500 out of the vector decoder.
  const malformedVectorHeal = await createSignedDocumentSyncRequest({
    contentKeyCommitment: healedCommitment,
    checkpoint: true,
    contentKeyBundle: healedBundle,
    created,
    includeContentKeyBundle: true,
    owner,
    root: revokedRoot,
  });
  const malformedVectorResponse = await postDocumentSync(owner, created.id, {
    ...malformedVectorHeal.request,
    outgoingUpdates: malformedVectorHeal.request.outgoingUpdates.map(
      (update) => ({ ...update, partialEndVersionVector: "not-a-vector" }),
    ),
  });
  // What a baseline covers is read from its segments' vectors, so one that
  // does not decode is refused as a client error, not a 500 from the decoder.
  expect(malformedVectorResponse.status).toBe(409);
  expect(await malformedVectorResponse.json()).toMatchObject({
    code: DOCUMENT_SYNC_ERROR_CODES.baselineGroupInvalid,
  });

  // Replaying the already-committed pre-revoke baseline cannot anchor the
  // advance: the idempotent-retry path would keep its old-epoch write header,
  // so no baseline readable under the new key would exist.
  const replayedBaselineResponse = await postDocumentSync(owner, created.id, {
    ...healedRequestEnvelope,
    outgoingUpdates: preRevokeBaseline,
  });
  expect(replayedBaselineResponse.status).toBe(409);
  expect((await replayedBaselineResponse.json()).error).toBe(
    "Document content-key rotation baseline must be newly written",
  );

  // A baseline encrypted under another key than the one the heal's bundle
  // commits to would be unreadable to every reader of the new epoch.
  const otherKeyBaseline = await createSignedAtomicRotationBaseline({
    dependencyManifestHashes: [revokedRoot.bundle.manifestHash],
    accessManifestHash: created.manifestHash,
    contentKeyCommitment: CONTENT_KEY_COMMITMENT_FIXTURE,
    contentKeyEpoch: healedBundle.contentKeyEpoch,
    documentId: created.id,
    organizationId,
    owner,
    targetHash: healedBundle.targetHash,
  });
  const otherKeyResponse = await postDocumentSync(owner, created.id, {
    ...healedRequestEnvelope,
    outgoingUpdates: otherKeyBaseline,
  });
  expect(otherKeyResponse.status).toBe(400);
  expect((await otherKeyResponse.json()).error).toBe(
    "Document update envelope does not commit to its epoch's content key",
  );

  // The device holding the full history heals with a covering baseline.
  const coveringBaseline = await createSignedAtomicRotationBaseline({
    dependencyManifestHashes: [revokedRoot.bundle.manifestHash],
    accessManifestHash: created.manifestHash,
    contentKeyCommitment: healedCommitment,
    contentKeyEpoch: healedBundle.contentKeyEpoch,
    documentId: created.id,
    organizationId,
    owner,
    targetHash: healedBundle.targetHash,
  });
  const coveringResponse = await postDocumentSync(owner, created.id, {
    ...healedRequestEnvelope,
    outgoingUpdates: coveringBaseline,
  });
  expect(coveringResponse.status).toBe(200);
  const healed = await coveringResponse.json();
  expect(isDocumentSyncResponse(healed)).toBe(true);
  expect(healed.acceptedOutgoingUpdateIds).toEqual(
    coveringBaseline.map((segment) => segment.id),
  );

  const { response, projection } = await getWriterProjection(owner, created.id);
  expect(response.status).toBe(200);
  expect(isDocumentWriterProjectionResponse(projection)).toBe(true);
  const healedProjection = projection as DocumentWriterProjectionResponse;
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
  const supersededReadOnlyResponse = await postDocumentSync(owner, created.id, {
    contentKeyEpoch: created.contentKeyEpoch,
    expectedLinkSetManifestHash: created.manifestHash,
    expectedTargetHash: created.targetHash,
    localVersionVector: null,
    outgoingUpdates: [],
    supportsPullPagination: true,
  });
  expect(supersededReadOnlyResponse.status).toBe(409);
  expect((await supersededReadOnlyResponse.json()).code).toBe(
    "document_sync_state_stale",
  );

  // An idempotent retry of the successful heal (lost ack) is accepted: its
  // already-committed baseline inserts nothing and cannot regress coverage.
  const retriedHealResponse = await postDocumentSync(owner, created.id, {
    ...healedRequestEnvelope,
    outgoingUpdates: coveringBaseline,
  });
  expect(retriedHealResponse.status).toBe(200);

  // A NEW baseline at the (now current) healed epoch that does not cover the
  // committed frontier — e.g. a pre-heal checkpoint replayed with a fresh id
  // after a lost heal ack — must not shadow the covering baseline as the
  // newest one the redirect reads.
  const regressingCheckpoint = await createSignedDocumentSyncRequest({
    contentKeyCommitment: healedCommitment,
    checkpoint: true,
    contentKeyBundle: healedBundle,
    created,
    owner,
    root: revokedRoot,
  });
  const regressingResponse = await postDocumentSync(
    owner,
    created.id,
    regressingCheckpoint.request,
  );
  expect(regressingResponse.status).toBe(409);
  expect(await regressingResponse.json()).toEqual({
    code: DOCUMENT_SYNC_ERROR_CODES.checkpointCoverageConflict,
    error:
      "Document content-key rotation baseline does not cover the committed frontier",
  });

  // A concurrent healer that lost the race submits its OWN fresh key at the
  // now-occupied epoch. That conflict must be coded stale — the client's
  // retry path refetches the healed projection and resubmits against it —
  // never an uncoded terminal 409 that strands the loser's queued writes.
  const losingBaseline = await createSignedAtomicRotationBaseline({
    dependencyManifestHashes: [revokedRoot.bundle.manifestHash],
    accessManifestHash: created.manifestHash,
    contentKeyCommitment: LOSING_COMMITMENT,
    contentKeyEpoch: healedBundle.contentKeyEpoch,
    documentId: created.id,
    organizationId,
    owner,
    targetHash: healedBundle.targetHash,
  });
  const losingHealResponse = await postDocumentSync(owner, created.id, {
    ...healedRequestEnvelope,
    contentKeyBundle: {
      ...healedRequestEnvelope.contentKeyBundle,
      contentKeyCommitment: LOSING_COMMITMENT,
      targets: healedBundle.targets.map((target) => ({
        ...target,
        ...contentKeyEnvelopeFixture(
          "Document",
          `document-key:${created.id}:losing-healer`,
        ),
      })),
    },
    outgoingUpdates: losingBaseline,
  });
  expect(losingHealResponse.status).toBe(409);
  expect(await losingHealResponse.json()).toEqual({
    code: "document_sync_state_stale",
    error: "Document content-key bundle conflict",
  });
}, 20_000);

test("a baseline-free heal advances the content-key epoch over committed history and preserves cold-pull and dek-log readback", async () => {
  const owner = createTestUser();
  await registerUser(owner);
  await authenticate(owner);
  const root = await bootstrapRoot(owner);
  const created = await createDocument({ owner, root });

  // Commit an epoch-1 update so committed history is non-empty before rotation.
  const preRevokeSync = await createSignedDocumentSyncRequest({
    created,
    owner,
    root,
  });
  const preRevokeResponse = await postDocumentSync(
    owner,
    created.id,
    preRevokeSync.request,
  );
  expect(preRevokeResponse.status).toBe(200);
  const preRevokeUpdateIds = preRevokeSync.request.outgoingUpdates.map(
    (update) => update.id,
  );
  expect(preRevokeUpdateIds).toHaveLength(1);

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
  const revokedRoot = { bundle: revokedManifest, kekState: revokedKek };

  // Submit a baseline-free heal: epoch 2 signedBundle + predecessorBridge +
  // sealedKeyring + an ordinary epoch-2 update, with zero baseline segments.
  const baselineFreeHeal = await createSignedDocumentSyncRequest({
    contentKeyBundle: healedBundle,
    contentKeyCommitment: healedBundle.contentKeyCommitment,
    created,
    includeContentKeyBundle: true,
    owner,
    root: revokedRoot,
  });
  expect(
    baselineFreeHeal.request.outgoingUpdates.every(
      (update) => update.baselineId === undefined,
    ),
  ).toBe(true);
  const healResponse = await postDocumentSync(
    owner,
    created.id,
    baselineFreeHeal.request,
  );
  expect(healResponse.status).toBe(200);
  const healBody: unknown = await healResponse.json();
  expect(isDocumentSyncResponse(healBody)).toBe(true);
  const healUpdateIds = baselineFreeHeal.request.outgoingUpdates.map(
    (update) => update.id,
  );
  expect((healBody as DocumentSyncResponse).acceptedOutgoingUpdateIds).toEqual(
    healUpdateIds,
  );

  // Cold pull returns both epoch-1 and epoch-2 updates plus epoch 1's bundle
  // so a fresh device can decrypt old-epoch history directly via the keyring.
  const coldPullResponse = await postDocumentSync(owner, created.id, {
    contentKeyEpoch: healedBundle.contentKeyEpoch,
    expectedLinkSetManifestHash: healedBundle.linkSetManifestHash,
    expectedTargetHash: healedBundle.targetHash,
    localVersionVector: null,
    outgoingUpdates: [],
    supportsPullPagination: true,
  });
  expect(coldPullResponse.status).toBe(200);
  const coldPullBody: unknown = await coldPullResponse.json();
  expect(isDocumentSyncResponse(coldPullBody)).toBe(true);
  const coldPull = coldPullBody as DocumentSyncResponse;
  const pulledIds = coldPull.updates.map((update) => update.id);
  expect(pulledIds).toEqual(
    expect.arrayContaining([...preRevokeUpdateIds, ...healUpdateIds]),
  );
  expect(
    (coldPull.contentKeyBundles ?? []).map((bundle) => bundle.contentKeyEpoch),
  ).toContain(1);

  // Writer projection reflects epoch 2 and exposes its sealedKeyring.
  const { response: projectionResponse, projection } =
    await getWriterProjection(owner, created.id);
  expect(projectionResponse.status).toBe(200);
  expect(isDocumentWriterProjectionResponse(projection)).toBe(true);
  const healedProjection = projection as DocumentWriterProjectionResponse;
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
