import { expect, test } from "bun:test";
import { expectErrorInstance } from "../../../test/helpers/blobs/multipartStageFixtures";
import { createReadableCommittedBlobFixture } from "../../../test/helpers/blobs/mutationFixtures";
import { registerServiceUser } from "../../../test/helpers/registerServiceUser";
import { createServiceTestRuntime } from "../../../test/helpers/serviceRuntime";
import { GetBlobError, getBlobBytes } from "./getBlob";

test("getBlobBytes streams object-store blobs for readable users", async () => {
  const encryptedBytes = "streamed-service-blob-bytes";
  const { blob, byteLength, objectStore, registration, sha256 } =
    await createReadableCommittedBlobFixture({
      encryptedBytes,
      slotId: "streamed-service-slot",
      uploadToStore: true,
    });
  let streamRead = false;
  const runtime = {
    ...createServiceTestRuntime(),
    blobObjectStore: {
      ...objectStore,
      getObjectStream: async (key: string) => {
        streamRead = true;
        return objectStore.getObjectStream(key);
      },
    },
  };

  const result = await getBlobBytes(runtime, {
    blobId: blob.id,
    userId: registration.userId,
  });

  expect(result.blobId).toBe(blob.id);
  expect(result.byteLength).toBe(byteLength);
  expect(result.sha256).toBe(sha256);
  await expect(new Response(result.encryptedBytes).text()).resolves.toBe(
    encryptedBytes,
  );
  expect(streamRead).toBe(true);
});

test("getBlobBytes returns object streams without buffering them", async () => {
  const { blob, registration, storageKey } =
    await createReadableCommittedBlobFixture({
      encryptedBytes: "lazy-streamed-service-blob",
      slotId: "lazy-streamed-service-slot",
    });
  let pulls = 0;
  const runtime = {
    ...createServiceTestRuntime(),
    blobObjectStore: {
      ...createServiceTestRuntime().blobObjectStore,
      getObjectStream: async (key: string) => {
        expect(key).toBe(storageKey);

        return new ReadableStream<Uint8Array>(
          {
            pull(controller) {
              pulls += 1;
              controller.enqueue(
                new TextEncoder().encode(
                  pulls === 1 ? "lazy-streamed-" : "service-blob",
                ),
              );
              if (pulls === 2) {
                controller.close();
              }
            },
          },
          { highWaterMark: 0 },
        );
      },
    },
  };

  const result = await getBlobBytes(runtime, {
    blobId: blob.id,
    userId: registration.userId,
  });

  expect(pulls).toBe(0);
  const reader = result.encryptedBytes.getReader();
  const firstChunk = await reader.read();
  expect(new TextDecoder().decode(firstChunk.value)).toBe("lazy-streamed-");
  expect(pulls).toBe(1);
  await reader.cancel();
});

test("getBlobBytes reports not-found and forbidden cases", async () => {
  const { blob, registration } = await createReadableCommittedBlobFixture({
    encryptedBytes: "private-service-blob-bytes",
    slotId: "service-slot",
  });
  const other = await registerServiceUser();

  const missing = await expectErrorInstance(
    getBlobBytes(createServiceTestRuntime(), {
      blobId: crypto.randomUUID(),
      userId: registration.userId,
    }),
    GetBlobError,
    "getBlobBytes",
  );
  expect(missing.status).toBe(404);
  expect(missing.message).toBe("Blob not found");

  const forbidden = await expectErrorInstance(
    getBlobBytes(createServiceTestRuntime(), {
      blobId: blob.id,
      userId: other.registration.userId,
    }),
    GetBlobError,
    "getBlobBytes",
  );
  expect(forbidden.status).toBe(403);
  expect(forbidden.message).toBe("Forbidden");
});

test("getBlobBytes codes missing object-store bytes as 409 blob_bytes_missing", async () => {
  const { blob, registration } = await createReadableCommittedBlobFixture({
    encryptedBytes: "missing-service-blob-bytes",
    slotId: "missing-service-slot",
  });
  const runtime = {
    ...createServiceTestRuntime(),
    blobObjectStore: {
      ...createServiceTestRuntime().blobObjectStore,
      getObjectStream: async () => null,
    },
  };

  const missingBytes = await expectErrorInstance(
    getBlobBytes(runtime, {
      blobId: blob.id,
      userId: registration.userId,
    }),
    GetBlobError,
    "getBlobBytes",
  );
  expect(missingBytes.status).toBe(409);
  expect(missingBytes.code).toBe("blob_bytes_missing");
  expect(missingBytes.message).toBe("Blob bytes not found");
});
