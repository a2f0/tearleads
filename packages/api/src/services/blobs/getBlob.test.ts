import { expect, test } from "bun:test";
import { db } from "@tearleads/api-shared/postgres";
import { blobs } from "@tearleads/api-shared/schema";
import { eq } from "drizzle-orm";
import { expectErrorInstance } from "../../../test/helpers/blobs/multipartStageFixtures";
import { createReadableCommittedBlobFixture } from "../../../test/helpers/blobs/mutationFixtures";
import { registerServiceUser } from "../../../test/helpers/registerServiceUser";
import { createServiceTestRuntime } from "../../../test/helpers/serviceRuntime";
import type { PublishedRealtimeEvent } from "../../realtime/publishedRealtimeEvents";
import {
  listContainerDocumentHeads,
  listContainerDocuments,
} from "../containers/listContainerDocuments";
import { GetBlobError, getBlobBytes, reportMissingBlobBytes } from "./getBlob";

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

test("getBlobBytes codes missing bytes, marks repair wakeup, and clears on restored bytes", async () => {
  const { blob, document, objectStore, registration } =
    await createReadableCommittedBlobFixture({
      encryptedBytes: "missing-service-blob-bytes",
      slotId: "missing-service-slot",
      uploadToStore: true,
    });
  const published: PublishedRealtimeEvent[] = [];
  let bytesAbsent = true;
  const baseRuntime = createServiceTestRuntime();
  const runtime = {
    ...baseRuntime,
    blobObjectStore: {
      ...objectStore,
      getObjectStream: async (key: string) =>
        bytesAbsent ? null : objectStore.getObjectStream(key),
    },
    eventPublisher: {
      ...baseRuntime.eventPublisher,
      publish: async (event: PublishedRealtimeEvent) => {
        published.push(event);
      },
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

  expect(published).toEqual([
    {
      attachmentRepair: true,
      containerIds: [registration.rootContainerId],
      containerPaths: {
        [registration.rootContainerId]: [registration.rootContainerId],
      },
      documentId: document.id,
      type: "document_update_created",
    },
  ]);

  const listed = await listContainerDocuments(
    runtime,
    registration.rootContainerId,
    registration.userId,
  );
  expect(
    listed.items.find((d) => d.id === document.id)?.hasMissingBlobBytes,
  ).toBe(true);
  const heads = await listContainerDocumentHeads(
    runtime,
    registration.rootContainerId,
    registration.userId,
  );
  expect(
    heads.heads.find((d) => d.id === document.id)?.hasMissingBlobBytes,
  ).toBe(true);

  // Repeat missing-bytes reads within the throttle window do not storm wakeups.
  await expectErrorInstance(
    getBlobBytes(runtime, { blobId: blob.id, userId: registration.userId }),
    GetBlobError,
    "getBlobBytes",
  );
  expect(published).toHaveLength(1);

  // Once bytes are observable again, reading clears `bytesMissingAt`.
  bytesAbsent = false;
  const restored = await getBlobBytes(runtime, {
    blobId: blob.id,
    userId: registration.userId,
  });
  await restored.encryptedBytes.cancel();
  const [blobRow] = await db
    .select({ bytesMissingAt: blobs.bytesMissingAt })
    .from(blobs)
    .where(eq(blobs.id, blob.id));
  expect(blobRow?.bytesMissingAt).toBeNull();
});

test("reportMissingBlobBytes verifies object-store absence before marking", async () => {
  const { blob, document, objectStore, registration } =
    await createReadableCommittedBlobFixture({
      encryptedBytes: "report-missing-blob-bytes",
      slotId: "report-missing-slot",
      uploadToStore: true,
    });
  const other = await registerServiceUser();
  const published: PublishedRealtimeEvent[] = [];
  let bytesAbsent = false;
  const baseRuntime = createServiceTestRuntime();
  const runtime = {
    ...baseRuntime,
    blobObjectStore: {
      ...objectStore,
      getObjectStream: async (key: string) =>
        bytesAbsent ? null : objectStore.getObjectStream(key),
    },
    eventPublisher: {
      ...baseRuntime.eventPublisher,
      publish: async (event: PublishedRealtimeEvent) => {
        published.push(event);
      },
    },
  };

  // Unauthorized callers are rejected before touching object storage.
  const forbidden = await expectErrorInstance(
    reportMissingBlobBytes(runtime, {
      blobId: blob.id,
      userId: other.registration.userId,
    }),
    GetBlobError,
    "reportMissingBlobBytes",
  );
  expect(forbidden.status).toBe(403);

  // Spoofed report while bytes exist does not mark the blob or publish a wakeup.
  expect(
    await reportMissingBlobBytes(runtime, {
      blobId: blob.id,
      userId: registration.userId,
    }),
  ).toEqual({ blobId: blob.id, bytesMissing: false });
  expect(published).toHaveLength(0);

  // Real absence verifies and publishes the repair wakeup.
  bytesAbsent = true;
  expect(
    await reportMissingBlobBytes(runtime, {
      blobId: blob.id,
      userId: registration.userId,
    }),
  ).toEqual({ blobId: blob.id, bytesMissing: true });
  expect(published).toHaveLength(1);
  expect(published[0]).toMatchObject({
    attachmentRepair: true,
    documentId: document.id,
    type: "document_update_created",
  });
});
