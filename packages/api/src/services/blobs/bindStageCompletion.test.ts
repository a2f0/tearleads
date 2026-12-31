import { expect, test } from "bun:test";
import { documentWithRoot } from "../../../test/helpers/blobs/attachmentDocumentVersionKit";
import {
  createDeclaredStageBindScenario,
  createStagedBindScenario,
  loadStageCompletedAt,
  loadStoredBlobs,
  uploadRawMemoryStagePart,
} from "../../../test/helpers/blobs/bindTestFixtures";
import {
  bindForTest,
  blobAttachmentTestRuntime,
  buildBind,
} from "../../../test/helpers/blobs/blobAttachmentKit";
import { readBlobObjectText } from "../../../test/helpers/blobs/blobObjectStore";
import {
  completeStageAsBind,
  firstPartOf,
} from "../../../test/helpers/blobs/blobStageParts";
import { getDefaultOrganizationId } from "../../../test/helpers/organizations/organizationMembership";
import { BlobObjectStoreError } from "../../adapters/blobObjectStore";
import { sha256Hex } from "../../utils/sha256";
import { initiateMultipartBlobStage } from "./multipartStage";

const runtime = blobAttachmentTestRuntime;

test("a bind assembles and promotes a stage nobody completed", async () => {
  const { blobId, owner, request, stagedBlob } =
    await createStagedBindScenario();
  expect(await loadStageCompletedAt(stagedBlob.stageId)).toBeNull();

  await expect(
    bindForTest({ blobId, owner, request }),
  ).resolves.toBeUndefined();
  expect(await loadStoredBlobs(blobId)).toHaveLength(1);
});

test("a bind refuses a stage with no uploaded parts", async () => {
  const { blobId, owner, request } = await createDeclaredStageBindScenario({
    uploaded: "nothing",
  });
  await expect(bindForTest({ blobId, owner, request })).rejects.toMatchObject({
    status: 409,
    message: "Blob multipart stage has no uploaded parts",
  });
  expect(await loadStoredBlobs(blobId)).toEqual([]);
});

test("a bind refuses and deletes assembled bytes that miss the declared digest", async () => {
  const { blobId, key, owner, request } = await createDeclaredStageBindScenario(
    { uploaded: "tampered" },
  );
  await expect(bindForTest({ blobId, owner, request })).rejects.toMatchObject({
    status: 409,
    message: "Blob sha256 does not match multipart upload",
  });
  expect(await loadStoredBlobs(blobId)).toEqual([]);
  expect(await readBlobObjectText(runtime.blobObjectStore, key)).toBeNull();
});

test("a bind retried after it completed the stage promotes the same bytes", async () => {
  const { blobId, owner, request } = await createDeclaredStageBindScenario({
    uploaded: "envelope",
  });
  // The first attempt completes the stage, then its transaction is refused.
  const { stagedBlob: staged } = request;
  if (!staged) throw new Error("Expected a staged blob");
  await expect(
    bindForTest({
      blobId,
      owner,
      request: {
        ...request,
        contentKeyBundle: {
          ...request.contentKeyBundle,
          targetHash: "0".repeat(64),
        },
      },
    }),
  ).rejects.toMatchObject({
    message: "Blob content-key target hash mismatch",
  });
  expect(await loadStageCompletedAt(staged.stageId)).not.toBeNull();
  await expect(
    bindForTest({ blobId, owner, request }),
  ).resolves.toBeUndefined();
  expect(await loadStoredBlobs(blobId)).toHaveLength(1);
});

// Completion assembles only parts 1..k covering the declared length: a stray
// part numbered past them cannot change, or poison, the object.
test("a bind ignores a stray part past the declared length", async () => {
  const { blobId, owner, request, stage } =
    await createDeclaredStageBindScenario({ uploaded: "envelope" });
  await uploadRawMemoryStagePart({
    bytes: new Uint8Array([1, 2, 3]),
    partNumber: 2,
    stage,
  });

  await expect(
    bindForTest({ blobId, owner, request }),
  ).resolves.toBeUndefined();
  expect(await loadStoredBlobs(blobId)).toHaveLength(1);
});

test("a bind names a missing part without consuming the upload", async () => {
  const { blobId, bytes, owner, request, stage } =
    await createDeclaredStageBindScenario({ uploaded: "nothing" });
  await uploadRawMemoryStagePart({ bytes, partNumber: 2, stage });
  await expect(bindForTest({ blobId, owner, request })).rejects.toMatchObject({
    status: 409,
    message: "Blob multipart stage is missing part 1",
  });

  // The upload survives the refusal: sending the missing part completes it.
  await uploadRawMemoryStagePart({ bytes, partNumber: 1, stage });
  await expect(
    bindForTest({ blobId, owner, request }),
  ).resolves.toBeUndefined();
  expect(await loadStoredBlobs(blobId)).toHaveLength(1);
});

// The completion that assembles the object digests it while the envelope
// header is observed, so a first bind never reads the object a second time.
test("a first bind reads the assembled object once", async () => {
  const { blobId, owner, request } = await createDeclaredStageBindScenario({
    uploaded: "envelope",
  });
  const store = runtime.blobObjectStore;
  const reads: string[] = [];
  runtime.blobObjectStore = {
    ...store,
    completeMultipartUpload: (input) => {
      reads.push(input.observe ? "completion observed" : "completion");
      return store.completeMultipartUpload(input);
    },
    getObjectStream: (key) => {
      reads.push("object read");
      return store.getObjectStream(key);
    },
  };
  try {
    await expect(
      bindForTest({ blobId, owner, request }),
    ).resolves.toBeUndefined();
  } finally {
    runtime.blobObjectStore = store;
  }
  expect(reads).toEqual(["completion observed"]);
  expect(await loadStoredBlobs(blobId)).toHaveLength(1);
});

// Two binds complete one stage at once. The second finds the upload consumed
// and no object yet, while the first finishes completing it. Re-reading the
// now-complete stage adopts that object, instead of reporting the stage gone
// (which would make the client discard it and upload the bytes again).
test("a completion racing another completion adopts the completed stage", async () => {
  const { owner, stage, stagedBlob } = await createDeclaredStageBindScenario({
    uploaded: "envelope",
  });
  const input = { stageId: stage.stageId, userId: owner.userId };
  const store = runtime.blobObjectStore;
  let assembling = false;
  let releaseCompletion = () => {};
  const completionHeld = new Promise<void>((resolve) => {
    releaseCompletion = resolve;
  });
  let signalAssembling = () => {};
  const assemblingStarted = new Promise<void>((resolve) => {
    signalAssembling = resolve;
  });
  let first: ReturnType<typeof completeStageAsBind> = Promise.resolve(null);
  runtime.blobObjectStore = {
    ...store,
    completeMultipartUpload: async (completion) => {
      assembling = true;
      signalAssembling();
      await completionHeld;
      try {
        return await store.completeMultipartUpload(completion);
      } finally {
        assembling = false;
      }
    },
    // The racing read lands while the first completion is still assembling,
    // and that completion then finishes before the racer looks again.
    getObjectStream: async (key) => {
      if (!assembling) return store.getObjectStream(key);
      releaseCompletion();
      await first;
      return null;
    },
    listParts: (parts) =>
      assembling
        ? Promise.reject(
            new BlobObjectStoreError(
              "Multipart upload not found",
              "multipart_upload_not_found",
            ),
          )
        : store.listParts(parts),
  };
  try {
    first = completeStageAsBind(runtime, input);
    await assemblingStarted;
    const racing = await completeStageAsBind(runtime, input);
    expect(racing).toMatchObject({ sha256: stagedBlob.sha256 });
    await expect(first).resolves.toMatchObject({ sha256: stagedBlob.sha256 });
  } finally {
    releaseCompletion();
    runtime.blobObjectStore = store;
  }
});

// The stage is complete once its digest matches; the envelope is judged after.
// A malformed envelope is refused without un-completing the stage, so a retry
// reads the same object and is refused the same way rather than reassembling.
test("a bind refuses a malformed envelope after completing its stage", async () => {
  const { document, owner, root } = await documentWithRoot();
  const organizationId = await getDefaultOrganizationId(owner.userId);
  const blobId = crypto.randomUUID();
  const bytes = new Uint8Array(64).fill(7);
  const stage = await initiateMultipartBlobStage(runtime, {
    byteLength: bytes.byteLength,
    firstParts: firstPartOf(bytes),
    organizationId,
    sha256: sha256Hex(bytes),
    userId: owner.userId,
  });
  await uploadRawMemoryStagePart({ bytes, partNumber: 1, stage });
  const { request } = await buildBind({
    blobId,
    document,
    owner,
    root,
    stagedBlob: { sha256: sha256Hex(bytes), stageId: stage.stageId },
  });

  for (let attempt = 0; attempt < 2; attempt += 1) {
    await expect(bindForTest({ blobId, owner, request })).rejects.toMatchObject(
      { status: 400 },
    );
    expect(await loadStageCompletedAt(stage.stageId)).not.toBeNull();
  }
  expect(await loadStoredBlobs(blobId)).toEqual([]);
});
