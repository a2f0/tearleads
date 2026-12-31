import { expect, test } from "bun:test";
import { db } from "@tearleads/api-shared/postgres";
import { computeBlobContentKeyTargetHash } from "@tearleads/crypto";
import invariant from "invariant";
import {
  bindForTest,
  buildBind,
  stageBlob,
} from "../../../../test/helpers/blobs/blobAttachmentKit";
import {
  asContainerDestination,
  createSharedAuthorityActors,
  postContainerMutationJson,
} from "../../../../test/helpers/blobWorkflows/mutationFixtures";
import { buildRekeyRequest } from "../../../../test/helpers/containers/containerMutationRotations";
import { contentKeyEnvelopeFixture } from "../../../../test/helpers/contentKeyEnvelope";
import { createDocument } from "../../../../test/helpers/keyingWriterProjectionKit";
import { getLatestBlobContentKeyBundle } from "../../../access/read/blobContentKeyStore";
import { resolveCurrentBlobKekTargets } from "../../../access/read/blobKekTargets";
import { rewrapDocumentBlobContentKeyInTransaction } from "../../../access/write/blobContentKeyStore";

// The positive half of `assertExistingBlobSourceAuthority`: a non-author with
// current read on a document actively binding the blob holds source authority
// for those bytes, so it may bind them to a document it can write.
test("a source reader binds only its destination and cannot replace foreign wraps after rotation", async () => {
  const {
    children: [readable, writable],
    collaborator: reader,
    owner,
    root,
  } = await createSharedAuthorityActors(["read", "write"]);
  invariant(readable && writable, "expected shared read and write children");
  const source = await asContainerDestination(root, readable);
  const sourcePath = [root.bundle, source.bundle];
  const bound = await createDocument({
    owner,
    root: source,
    containerPath: sourcePath,
  });
  const blobId = crypto.randomUUID();
  const original = await buildBind({
    blobId,
    containerPath: sourcePath,
    document: bound,
    owner,
    root: source,
    stagedBlob: await stageBlob(owner, blobId),
  });
  await bindForTest({ blobId, owner, request: original.request });

  const destination = await asContainerDestination(root, writable);
  const destinationPath = [root.bundle, destination.bundle];
  const target = await createDocument({
    containerPath: destinationPath,
    owner: reader,
    root: destination,
  });
  const rebind = await buildBind({
    blobId,
    containerPath: destinationPath,
    contentKeyEpoch: 1,
    document: target,
    owner: reader,
    root: destination,
  });
  // Only the owner can rotate the source; the reader has no write authority there.
  await postContainerMutationJson(
    owner,
    `/containers/${readable.containerId}/rekey`,
    await buildRekeyRequest({
      parentKekState: root.kekState,
      previous: source.bundle,
      previousContainerPath: sourcePath,
      previousKekState: source.kekState,
      signer: owner,
    }),
  );
  const current = await resolveCurrentBlobKekTargets(blobId, db);
  const foreignTargets = current.targets.map((target) => ({
    ...target,
    ...contentKeyEnvelopeFixture("Blob", "foreign-replacement"),
  }));
  const targets = [
    ...foreignTargets,
    ...rebind.request.contentKeyBundle.targets,
  ];
  await expect(
    bindForTest({
      blobId,
      owner: reader,
      request: {
        ...rebind.request,
        contentKeyBundle: {
          ...rebind.request.contentKeyBundle,
          targets,
          targetHash: await computeBlobContentKeyTargetHash(
            targets.map(
              ({ wrappedKey: _key, wrappingMetadata: _metadata, ...target }) =>
                target,
            ),
          ),
        },
      },
    }),
  ).rejects.toThrow("Blob content-key target heads are stale");
  expect<unknown>(
    (await getLatestBlobContentKeyBundle(blobId, db))?.targets,
  ).toEqual(original.request.contentKeyBundle.targets);

  // The SDK submits only the new binding. The server carries A's old bytes exactly.
  await bindForTest({ blobId, owner: reader, request: rebind.request });

  const bundle = await getLatestBlobContentKeyBundle(blobId, db);
  expect(
    new Set(bundle?.targets.map((target) => target.documentId) ?? []),
  ).toEqual(new Set([bound.id, target.id]));
  expect<unknown>(
    bundle?.targets.filter((entry) => entry.documentId === bound.id),
  ).toEqual(original.request.contentKeyBundle.targets);
  // A's own later rewrap can still advance its epoch; B did not poison it.
  const ownTargets = foreignTargets.map((entry) => ({
    ...entry,
    ...contentKeyEnvelopeFixture("Blob", "owner-repair"),
  }));
  await db.transaction((tx) =>
    rewrapDocumentBlobContentKeyInTransaction(
      {
        documentId: bound.id,
        rewrap: { blobId, contentKeyEpoch: 1, targets: ownTargets },
      },
      tx,
    ),
  );
  const repaired = await getLatestBlobContentKeyBundle(blobId, db);
  expect<unknown>(
    repaired?.targets.filter((entry) => entry.documentId === bound.id),
  ).toEqual(ownTargets);
  expect<unknown>(
    repaired?.targets.filter((entry) => entry.documentId === target.id),
  ).toEqual(rebind.request.contentKeyBundle.targets);
});
