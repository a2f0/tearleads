import { expect, test } from "bun:test";
import invariant from "invariant";
import {
  bindForTest,
  buildBind,
  stageBlob,
} from "../../../../test/helpers/blobs/blobAttachmentKit";
import {
  asContainerDestination,
  createSharedAuthorityActors,
} from "../../../../test/helpers/blobWorkflows/mutationFixtures";
import { createDocument } from "../../../../test/helpers/keyingWriterProjectionKit";

test("writing a destination does not authorize rebinding a private existing blob", async () => {
  const {
    children: [shared],
    collaborator: writer,
    owner,
    root,
  } = await createSharedAuthorityActors(["write"]);
  invariant(shared, "expected shared destination child");
  const victim = await createDocument({ owner, root });
  const blobId = crypto.randomUUID();
  const original = await buildBind({
    blobId,
    document: victim,
    owner,
    root,
    stagedBlob: await stageBlob(owner, blobId),
  });
  await bindForTest({ blobId, owner, request: original.request });
  const destination = await asContainerDestination(root, shared);
  const containerPath = [root.bundle, destination.bundle];
  const target = await createDocument({
    owner: writer,
    root: destination,
    containerPath,
  });
  const attempted = await buildBind({
    blobId,
    document: target,
    owner: writer,
    root: destination,
    containerPath,
    contentKeyEpoch: 1,
  });
  // A request scoped to the destination still needs source read authority.
  await expect(
    bindForTest({ blobId, owner: writer, request: attempted.request }),
  ).rejects.toMatchObject({ status: 403 });
});
