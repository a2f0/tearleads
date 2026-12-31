import { expect, test } from "bun:test";
import {
  buildBindRequest,
  stageEncryptedBlob,
} from "../../../test/helpers/blobs/blobMutationFixtures";
import {
  bindMutationForTest,
  createMutationOwnerDocumentFixture,
} from "../../../test/helpers/blobs/mutationFixtures";
import { BlobMutationError } from "./blobMutations";

async function expectMalformedBindError(input: {
  readonly expectedMessage: string;
  readonly mutate: (
    request: Awaited<ReturnType<typeof buildBindRequest>>["request"],
  ) => void;
  readonly withStagedBlob?: boolean;
}) {
  const { container, document, owner } =
    await createMutationOwnerDocumentFixture();
  const blobId = crypto.randomUUID();
  const bind = await buildBindRequest({
    blobId,
    container,
    document,
    expectedBindingId: null,
    owner,
    slotId: "slot-a",
    ...(input.withStagedBlob
      ? { stagedBlob: await stageEncryptedBlob({ blobId, owner }) }
      : {}),
  });
  input.mutate(bind.request);

  await expect(
    bindMutationForTest({
      blobId: bind.verifiedBinding.blobId,
      owner,
      request: bind.request,
    }),
  ).rejects.toMatchObject(new BlobMutationError(input.expectedMessage, 400));
}

test("bindBlobAttachment rejects malformed signed event records", async () => {
  await expectMalformedBindError({
    expectedMessage: "Blob event.version is invalid",
    mutate: (request) => {
      request.event = { ...request.event, version: "2" };
    },
  });
});

test("bindBlobAttachment rejects malformed staged blob write headers", async () => {
  await expectMalformedBindError({
    expectedMessage: "Blob write header.version is invalid",
    mutate: (request) => {
      if (!request.stagedBlob) {
        throw new Error("Expected staged blob request");
      }
      request.stagedBlob.writeHeader = {
        ...request.stagedBlob.writeHeader,
        version: "2",
      };
    },
    withStagedBlob: true,
  });
});
