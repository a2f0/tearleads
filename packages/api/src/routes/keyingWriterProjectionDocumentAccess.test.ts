import { expect, test } from "bun:test";
import { db } from "@tearleads/api-shared/postgres";
import { documentContentKeyEpochs } from "@tearleads/api-shared/schema";
import type { DocumentSyncRequest } from "@tearleads/validators/request";
import { and, eq } from "drizzle-orm";
import invariant from "invariant";
import {
  postDocumentSync,
  revokeRoot,
  shareRoot,
} from "../../test/helpers/blobs/staleBundleHealKit";
import type { CreatedDocumentFixture } from "../../test/helpers/documents/documentAcknowledgementFixture";
import {
  accessManifestFromContainerResponse,
  createDocument,
  kekStateFromContainerResponse,
  registeredRoot,
  registeredRootDocument,
} from "../../test/helpers/keyingWriterProjectionKit";
import { registeredUser } from "../../test/helpers/registerUser";
import {
  commitSignedDocumentUpdate,
  expectDocumentSyncResponse,
  postReadOnlyDocumentSync,
} from "../../test/helpers/routes/writerProjectionFixtures";
import {
  expectServedContainerProjection,
  expectServedDocumentProjection,
  queryDocumentProjectionItem,
} from "../../test/helpers/servedWriterProjection";

test("read-only document sync works for a user with read access to a linked container", async () => {
  const { created, owner, root } = await registeredRootDocument();
  const recipient = await registeredUser();
  const { updateId } = await commitSignedDocumentUpdate({
    created,
    owner,
    root,
  });

  await shareRoot({ accessLevel: "read", owner, recipient, root });

  const projection = await expectServedDocumentProjection(
    created.id,
    recipient.token,
  );

  const synced = await expectDocumentSyncResponse(
    await postReadOnlyDocumentSync(recipient, created.id, {
      contentKeyEpoch: projection.contentKeyBundle.contentKeyEpoch,
      manifestHash: projection.contentKeyBundle.linkSetManifestHash,
      targetHash: projection.contentKeyBundle.targetHash,
    }),
  );
  expect(synced.updates.map((update) => update.id)).toContain(updateId);

  const stateChangingReadSyncResponse = await postDocumentSync(
    recipient,
    created.id,
    {
      contentKeyBundle: projection.contentKeyBundle,
      contentKeyEpoch: projection.contentKeyBundle.contentKeyEpoch,
      expectedLinkSetManifestHash:
        projection.contentKeyBundle.linkSetManifestHash,
      expectedTargetHash: projection.contentKeyBundle.targetHash,
      localVersionVector: null,
      outgoingUpdates: [],
      supportsPullPagination: true,
    } satisfies DocumentSyncRequest,
  );
  expect(stateChangingReadSyncResponse.status).toBe(400);
}, 10_000);

test("POST /documents/writer-projections/query blocks revoked users after root KEK rotation", async () => {
  const { owner, root } = await registeredRoot();
  const recipient = await registeredUser();
  const shared = await shareRoot({ owner, recipient, root });

  await expectServedContainerProjection(
    root.kekState.containerId,
    recipient.token,
  );

  const revoked = await revokeRoot({
    owner,
    revokedUser: recipient,
    root,
    shared,
  });
  expect(revoked.containerKek.containerKeyEpochId).not.toBe(
    shared.containerKek.containerKeyEpochId,
  );

  const created = await createDocument({
    owner,
    root: {
      bundle: await accessManifestFromContainerResponse(revoked),
      kekState: await kekStateFromContainerResponse(revoked),
      principalPolicies: root.principalPolicies,
    },
  });
  expect(created.documentKekTargets.linkedContainerKeyEpochIds).toEqual([
    revoked.containerKek.containerKeyEpochId,
  ]);
  expect(created.documentKekTargets.targets).toEqual([
    expect.objectContaining({
      containerId: root.kekState.containerId,
      containerKeyEpoch: revoked.containerKek.containerKeyEpoch,
      containerKeyEpochId: revoked.containerKek.containerKeyEpochId,
    }),
  ]);

  const ownerProjection = await expectServedDocumentProjection(
    created.id,
    owner.token,
  );
  expect(ownerProjection.contentKeyBundle.targets).toEqual([
    expect.objectContaining({
      containerId: root.kekState.containerId,
      containerKeyEpochId: revoked.containerKek.containerKeyEpochId,
    }),
  ]);

  expect(
    await queryDocumentProjectionItem(created.id, recipient.token),
  ).toMatchObject({
    documentId: created.id,
    failure: expect.objectContaining({ status: 403 }),
  });
}, 10_000);

/** The document's stored bundle row at its created content-key epoch. */
async function storedContentKeyBundle(created: CreatedDocumentFixture) {
  const [row] = await db
    .select({
      linkSetManifestHash: documentContentKeyEpochs.linkSetManifestHash,
      targetHash: documentContentKeyEpochs.targetHash,
    })
    .from(documentContentKeyEpochs)
    .where(
      and(
        eq(documentContentKeyEpochs.documentId, created.id),
        eq(documentContentKeyEpochs.contentKeyEpoch, created.contentKeyEpoch),
      ),
    )
    .limit(1);
  return row;
}

test("POST /documents/writer-projections/query refreshes same-epoch root share targets", async () => {
  const { created, owner, root } = await registeredRootDocument();
  const recipient = await registeredUser();
  const shared = await shareRoot({ owner, recipient, root });
  const storedBundleBeforeProjection = await storedContentKeyBundle(created);
  invariant(storedBundleBeforeProjection, "expected content-key bundle row");
  expect(storedBundleBeforeProjection.targetHash).toBe(created.targetHash);

  const projection = await expectServedDocumentProjection(
    created.id,
    recipient.token,
  );
  expect(projection.contentKeyBundle.contentKeyEpoch).toBe(
    created.contentKeyEpoch,
  );
  expect(projection.documentKekTargets.documentKeyTargetHash).toBe(
    projection.contentKeyBundle.targetHash,
  );
  expect(projection.contentKeyBundle.targetHash).not.toBe(
    storedBundleBeforeProjection.targetHash,
  );
  expect(projection.documentKekTargets.linkedContainerManifestHashes).toEqual([
    shared.manifestHead.manifestHash,
  ]);
  expect<unknown>(projection.contentKeyBundle.targets).toEqual([
    {
      ...created.contentKeyBundle.targets[0],
      containerManifestHash: shared.manifestHead.manifestHash,
    },
  ]);
  expect(projection.authorizingContainerPaths).toHaveLength(1);
  expect(
    projection.authorizingContainerPaths[0]?.containerKeks[0]?.containerManifestHistory?.map(
      (entry: { manifestHash: string }) => entry.manifestHash,
    ),
  ).toEqual([root.bundle.manifestHash]);

  expect(await storedContentKeyBundle(created)).toEqual(
    storedBundleBeforeProjection,
  );
}, 10_000);
