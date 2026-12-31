import { expect, test } from "bun:test";
import {
  createStagedBindScenario,
  loadStoredBlobs,
  withModifiedStagedWriteHeader,
} from "../../../test/helpers/blobs/bindTestFixtures";
import {
  bindForTest,
  buildBind,
  stageBlob,
} from "../../../test/helpers/blobs/blobAttachmentKit";

test("a writer cannot bind matching but false envelope and signed metadata hashes", async () => {
  const metadataHash = "c".repeat(64);
  const { blobId, document, owner, request, root } =
    await createStagedBindScenario({ overrides: { metadataHash } });
  const signedRequest = await withModifiedStagedWriteHeader(
    request,
    owner,
    { metadataHash },
    { resign: true },
  );
  await expect(
    bindForTest({ blobId, owner, request: signedRequest }),
  ).rejects.toMatchObject({
    status: 400,
    message: "Blob encrypted envelope metadata hash is invalid",
  });
  expect(await loadStoredBlobs(blobId)).toEqual([]);
  const retry = await buildBind({
    blobId,
    document,
    owner,
    root,
    stagedBlob: await stageBlob(owner, blobId),
  });
  await expect(
    bindForTest({ blobId, owner, request: retry.request }),
  ).resolves.toBeUndefined();
});

test("bind fixtures preserve a non-default content-key epoch", async () => {
  const { blobId, owner, request } = await createStagedBindScenario({
    contentKeyEpoch: 2,
  });
  await expect(
    bindForTest({ blobId, owner, request }),
  ).resolves.toBeUndefined();
});
