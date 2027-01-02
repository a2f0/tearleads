import { expect, test } from "bun:test";
import { fetchOnlyAttachment } from "../../../test/helpers/blobs/pureApiBlobOps";
import {
  buildChildBlobWrapTarget,
  canonicalizeBlobWrapTarget,
  stageAndBindDocumentBlob,
} from "../../../test/helpers/documents/blobRewrapFixtures";
import { withDocumentMutationArtifacts } from "../../../test/helpers/documents/documentAcknowledgementFixture";
import {
  buildDocumentLinkRequest,
  buildDocumentUnlinkRequest,
  commitDocumentLinkSet,
  rootDocumentWithChild,
} from "../../../test/helpers/documents/documentLinkMutation";
import { fetchDocumentProjection } from "../../../test/helpers/documents/pureApiDocumentOps";
import { kekStateFromContainerResponse } from "../../../test/helpers/keyingWriterProjectionKit";

test("a move keeps the envelope that the first link gave an attachment", async () => {
  const {
    child,
    createdDocument: document,
    owner,
    root,
  } = await rootDocumentWithChild();
  const { blobId } = await stageAndBindDocumentBlob({
    document,
    owner,
    root,
  });
  const original = await fetchOnlyAttachment(owner, document.id);
  const sourceTarget = original.contentKeyBundle.targets[0];
  if (!sourceTarget) throw new Error("Expected uploaded attachment");
  const target = canonicalizeBlobWrapTarget(sourceTarget, "source wrap");
  const childKek = await kekStateFromContainerResponse(child);
  const destinationTarget = buildChildBlobWrapTarget({
    baseTarget: target,
    child,
    childKek,
    wrapSeed: "first-destination-wrap",
  });
  const linkRequest = await buildDocumentLinkRequest({
    child,
    createdDocument: document,
    owner,
    root,
    blobRewraps: [
      { blobId, contentKeyEpoch: 1, targets: [target, destinationTarget] },
    ],
  });
  const linked = await commitDocumentLinkSet({
    documentId: document.id,
    operation: "link",
    owner,
    request: linkRequest,
  });

  const afterLink = await fetchOnlyAttachment(owner, document.id);
  // The upload's write committed to the pre-link target set, which the
  // listing now carries in full: only a set matching the current one is
  // omitted (#2903 P22).
  expect(original.writeAuthorization.targets).toBeUndefined();
  expect(afterLink.writeAuthorization.blobKeyTargetHash).toBe(
    original.blobKekTargets.blobKeyTargetHash,
  );
  expect(afterLink.blobKekTargets.blobKeyTargetHash).not.toBe(
    original.blobKekTargets.blobKeyTargetHash,
  );
  expect(afterLink.writeAuthorization.targets).toEqual(
    original.blobKekTargets.targets,
  );
  // The mover cites the envelope that the link committed: the API refuses
  // another wrap of the same key for a folder that has one.
  const retained = afterLink.contentKeyBundle.targets.find(
    (envelope) => envelope.containerId === child.containerId,
  );
  if (!retained) throw new Error("Expected the destination's envelope");
  const remainingTarget = canonicalizeBlobWrapTarget(retained, "retained wrap");
  const moved = await commitDocumentLinkSet({
    documentId: document.id,
    operation: "unlink",
    owner,
    request: await buildDocumentUnlinkRequest({
      child,
      linkedDocument: withDocumentMutationArtifacts(linkRequest, linked),
      owner,
      root,
      unlinkedContainer: root,
      unlinkedContainerPath: [root.bundle],
      remainingContainer: {
        ...root,
        bundle: child.accessManifest,
        kekState: childKek,
      },
      remainingContainerPath: [root.bundle, child.accessManifest],
      blobRewraps: [{ blobId, contentKeyEpoch: 1, targets: [remainingTarget] }],
    }),
  });
  const afterMove = await fetchOnlyAttachment(owner, document.id);
  expect(afterMove.contentKeyBundle.targets).toEqual([
    { ...destinationTarget, wrappingMetadata: sourceTarget.wrappingMetadata },
  ]);
  expect(afterMove.blobKekTargets.documentManifestHashes).toEqual([
    moved.manifestHash,
  ]);
  const projection = await fetchDocumentProjection(owner, document.id);
  expect(projection.documentManifest.manifestHash).toBe(moved.manifestHash);
  expect(projection.documentManifest.state).toMatchObject({
    linkedContainerIds: [child.containerId],
  });
  expect(projection.contentKeyBundleStale).toBeUndefined();
}, 20_000);
