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

test("a signed metadata mismatch rolls back the bind and permits a correct retry", async () => {
  const { blobId, owner, request } = await createStagedBindScenario();
  const mismatchedRequest = await withModifiedStagedWriteHeader(
    request,
    owner,
    { metadataHash: "0".repeat(64) },
    { resign: true },
  );
  await expect(
    bindForTest({ blobId, owner, request: mismatchedRequest }),
  ).rejects.toMatchObject({
    status: 400,
    message: "Blob encrypted envelope does not match its signed write header",
  });
  await expect(
    bindForTest({ blobId, owner, request }),
  ).resolves.toBeUndefined();
});

test("an envelope for another blob cannot be promoted under a valid signed bind", async () => {
  const { blobId, owner, request } = await createStagedBindScenario({
    stageBlobId: crypto.randomUUID(),
  });
  await expect(bindForTest({ blobId, owner, request })).rejects.toMatchObject({
    status: 400,
    message: "Blob encrypted envelope does not match its signed write header",
  });
});

// Each of the five bound fields gets its own case. The "another blob" fixture
// above moves blobId, contentRecordId, metadataHash and nonceDomainHash
// together, so it would still pass with any one comparison deleted; these
// vary exactly one field each, so each comparison is load-bearing.
for (const [field, override] of [
  ["blobId", { blobId: "33333333-3333-4333-8333-333333333333" }],
  ["contentKeyEpoch", { contentKeyEpoch: 2 }],
  [
    "contentRecordId",
    {
      contentRecordId: "44444444-4444-4444-8444-444444444444",
    },
  ],
  ["metadataHash", { metadataHash: "c".repeat(64) }],
  ["nonceDomainHash", { nonceDomainHash: "d".repeat(64) }],
] as const) {
  test(`an envelope whose ${field} alone differs is refused`, async () => {
    const { blobId, owner, request } = await createStagedBindScenario({
      overrides: override,
    });
    await expect(bindForTest({ blobId, owner, request })).rejects.toMatchObject(
      {
        status: 400,
        message:
          "Blob encrypted envelope does not match its signed write header",
      },
    );
  });
}

// The unit tests drive `summarizeBlobEnvelopeStage` directly. This drives the
// service, so it also proves prevalidation is wired in before promotion.
test("staged bytes that are not an envelope are refused before promotion", async () => {
  // Signed correctly over its own hash, so the envelope is the only thing wrong.
  const {
    blobId,
    document,
    owner,
    request: rejected,
    root,
  } = await createStagedBindScenario({
    bytes: new Uint8Array(64).fill(1),
  });
  await expect(
    bindForTest({ blobId, owner, request: rejected }),
  ).rejects.toMatchObject({
    status: 400,
    message: "Blob encrypted bytes magic is invalid",
  });
  expect(await loadStoredBlobs(blobId)).toEqual([]);

  const { request } = await buildBind({
    blobId,
    document,
    owner,
    root,
    stagedBlob: await stageBlob(owner, blobId),
  });
  await expect(
    bindForTest({ blobId, owner, request }),
  ).resolves.toBeUndefined();
});

test("a bad signature takes precedence over a mismatched envelope", async () => {
  const { blobId, owner, request } = await createStagedBindScenario();
  const tamperedRequest = await withModifiedStagedWriteHeader(
    request,
    owner,
    { metadataHash: "0".repeat(64) },
    { resign: false },
  );
  await expect(
    bindForTest({ blobId, owner, request: tamperedRequest }),
  ).rejects.toMatchObject({
    message: "write header signature verification failed",
  });
  await expect(
    bindForTest({ blobId, owner, request }),
  ).resolves.toBeUndefined();
});
