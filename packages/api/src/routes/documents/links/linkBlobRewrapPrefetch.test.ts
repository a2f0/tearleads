import { expect, test } from "bun:test";
import { db } from "@tearleads/api-shared/postgres";
import { accessManifestHeads } from "@tearleads/api-shared/schema";
import { and, eq } from "drizzle-orm";
import { bindDocumentBlobWithChildRewrap } from "../../../../test/helpers/documents/blobRewrapFixtures";
import { buildDocumentLinkRequest } from "../../../../test/helpers/documents/documentLinkMutation";
import { postDocumentRoute } from "../../../../test/helpers/documents/routeFixtures";
import { createChildContainer } from "../../../../test/helpers/keyingWriterProjectionChild";
import {
  createDocument,
  kekStateFromContainerResponse,
  registeredRoot,
} from "../../../../test/helpers/keyingWriterProjectionKit";
import {
  prefetchBlobKekTargets,
  resolveCurrentBlobKekTargets,
} from "../../../access/read/blobKekTargets";

async function setup() {
  const { owner, root } = await registeredRoot();
  const child = await createChildContainer({ parent: root, signer: owner });
  const childKek = await kekStateFromContainerResponse(child);
  const post = (documentId: string, request: unknown) =>
    postDocumentRoute(owner.token, documentId, "link", request);
  const bindNew = async (
    document: Awaited<ReturnType<typeof createDocument>>,
    slotId: string,
  ) => {
    const { blobId, childTarget, rootTarget } =
      await bindDocumentBlobWithChildRewrap({
        child,
        childKek,
        document,
        owner,
        root,
        slotId,
        wrapSeed: `child-${slotId}`,
      });
    return { blobId, childTarget, target: rootTarget };
  };
  return { bindNew, child, owner, post, root };
}

test("a link's set-loaded rewraps still fail on the first invalid blob in request order", async () => {
  const { bindNew, child, owner, post, root } = await setup();
  const document = await createDocument({ owner, root });
  const first = await bindNew(document, "first");
  const second = await bindNew(document, "second");
  const badFirstRewrap = {
    // Cites a child KEK epoch the container does not have.
    blobId: first.blobId,
    contentKeyEpoch: 1,
    targets: [first.target, { ...first.childTarget, containerKeyEpoch: 9 }],
  };
  const badSecondRewrap = {
    // Cites an epoch the blob never had.
    blobId: second.blobId,
    contentKeyEpoch: 2,
    targets: [second.target, second.childTarget],
  };

  const expectLinkRefused = async (
    blobRewraps:
      | [typeof badFirstRewrap, typeof badSecondRewrap]
      | [typeof badSecondRewrap, typeof badFirstRewrap],
    error: string,
  ) => {
    const request = await buildDocumentLinkRequest({
      blobRewraps,
      child,
      createdDocument: document,
      owner,
      root,
    });
    const refused = await post(document.id, request);
    expect(refused.status).toBe(409);
    expect(await refused.json()).toEqual({ error });
  };

  await expectLinkRefused(
    [badFirstRewrap, badSecondRewrap],
    "Blob content-key targets do not match current KEK targets",
  );
  await expectLinkRefused(
    [badSecondRewrap, badFirstRewrap],
    "Blob content key epoch changed",
  );
});

test("a container that fails the set-loaded resolution fails only the blobs that reach it", async () => {
  const { bindNew, child, owner, post, root } = await setup();
  const healthyDocument = await createDocument({ owner, root });
  const healthy = await bindNew(healthyDocument, "healthy");
  const linkedDocument = await createDocument({ owner, root });
  const linked = await bindNew(linkedDocument, "linked");
  const link = await buildDocumentLinkRequest({
    child,
    createdDocument: linkedDocument,
    owner,
    root,
    blobRewraps: [
      {
        blobId: linked.blobId,
        contentKeyEpoch: 1,
        targets: [linked.target, linked.childTarget],
      },
    ],
  });
  expect((await post(linkedDocument.id, link)).status).toBe(200);

  const expectedHealthy = await resolveCurrentBlobKekTargets(
    healthy.blobId,
    db,
  );
  // Corrupt the child container's head: it now names the root's manifest.
  await db
    .update(accessManifestHeads)
    .set({ manifestHash: root.bundle.manifestHash })
    .where(
      and(
        eq(accessManifestHeads.objectKind, "container"),
        eq(accessManifestHeads.objectId, child.containerId),
      ),
    );
  const unprefetchedError = await resolveCurrentBlobKekTargets(
    linked.blobId,
    db,
  ).catch((error: unknown) => error);
  expect(unprefetchedError).toBeInstanceOf(Error);

  const prefetch = await prefetchBlobKekTargets(
    [healthy.blobId, linked.blobId],
    db,
  );
  // The union reaches the corrupt child, so no container set is cached.
  expect(prefetch.containerTargetById).toBeNull();
  expect(
    await resolveCurrentBlobKekTargets(healthy.blobId, db, false, prefetch),
  ).toEqual(expectedHealthy);
  const prefetchedError = await resolveCurrentBlobKekTargets(
    linked.blobId,
    db,
    false,
    prefetch,
  ).catch((error: unknown) => error);
  expect(prefetchedError).toEqual(unprefetchedError);

  // A healthy union is cached and resolves exactly as the per-blob reads do.
  const healthyPrefetch = await prefetchBlobKekTargets([healthy.blobId], db);
  expect(healthyPrefetch.containerTargetById).not.toBeNull();
  expect(
    await resolveCurrentBlobKekTargets(
      healthy.blobId,
      db,
      false,
      healthyPrefetch,
    ),
  ).toEqual(expectedHealthy);
});
