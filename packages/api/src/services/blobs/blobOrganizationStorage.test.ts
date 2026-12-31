import { expect, test } from "bun:test";
import {
  blobAuditObjects,
  blobStages,
  blobs,
} from "@tearleads/api-shared/schema";
import { eq } from "drizzle-orm";
import { authenticate } from "../../../test/helpers/authenticate";
import {
  buildBind,
  buildDetach,
} from "../../../test/helpers/blobs/blobAttachmentKit";
import { createBlobEnvelopeFixture } from "../../../test/helpers/blobs/blobEnvelope";
import {
  readBlobObjectBytes,
  readBlobObjectText,
} from "../../../test/helpers/blobs/blobObjectStore";
import { createBlobStageOwner } from "../../../test/helpers/blobs/blobStageOwner";
import {
  completeStageAsBind,
  firstPartOf,
  uploadSignedStagePart,
  uploadStagePart,
} from "../../../test/helpers/blobs/blobStageParts";
import { createFakeS3BlobObjectStore } from "../../../test/helpers/fakeS3BlobObjectStore";
import {
  bootstrapRoot,
  createDocument,
} from "../../../test/helpers/keyingWriterProjectionKit";
import { addOrganizationMember } from "../../../test/helpers/organizations/organizationMembership";
import { createServiceTestRuntime } from "../../../test/helpers/serviceRuntime";
import { createSignedMemoryBlobObjectStore as createMemoryBlobObjectStore } from "../../adapters/signedMemoryBlobObjectStore";
import { sha256Hex } from "../../utils/sha256";
import type { ApiServiceRuntime } from "../runtime";
import { reclaimDereferencedBlobs } from "./blobMaintenance";
import { bindBlobAttachment, detachBlobAttachment } from "./blobMutations";
import { getBlobBytes } from "./getBlob";
import {
  cleanupExpiredBlobStages,
  initiateMultipartBlobStage,
} from "./multipartStage";

const bytes = new TextEncoder().encode(
  "same encrypted bytes in two organizations",
);

async function stageBytes(
  runtime: ApiServiceRuntime,
  input: {
    readonly organizationId: string;
    readonly userId: string;
    readonly encryptedBytes?: Uint8Array;
    readonly complete?: boolean;
  },
  // Set for a signing store: the part goes to storage, not through the API.
  putSignedPart?: (url: string, bytes: Uint8Array) => Promise<unknown>,
) {
  const encryptedBytes = input.encryptedBytes ?? bytes;
  const metadata = {
    byteLength: encryptedBytes.byteLength,
    sha256: sha256Hex(encryptedBytes),
  };
  const stage = await initiateMultipartBlobStage(runtime, {
    ...metadata,
    ...input,
    firstParts: firstPartOf(encryptedBytes),
  });
  const key = `organizations/${input.organizationId}/blob-stages/${stage.stageId}`;
  expect(stage.organizationId).toBe(input.organizationId);
  if (input.complete !== false) {
    const part = {
      partNumber: 1,
      stageId: stage.stageId,
      uploadId: stage.uploadId,
      userId: input.userId,
    };
    if (putSignedPart) {
      await uploadSignedStagePart(runtime, putSignedPart, {
        ...part,
        bytes: encryptedBytes,
      });
    } else {
      await uploadStagePart(runtime, {
        ...part,
        bytes: encryptedBytes,
      });
    }
    await completeStageAsBind(runtime, {
      stageId: stage.stageId,
      userId: input.userId,
    });
  }
  return { ...stage, key };
}

test("stage creation checks organization access before creating an object-store upload", async () => {
  const owner = await createBlobStageOwner();
  const outsider = await createBlobStageOwner();
  const runtime = createServiceTestRuntime();
  let createdUploads = 0;
  const store = runtime.blobObjectStore;
  runtime.blobObjectStore = {
    ...store,
    createMultipartUpload: async (input) => {
      createdUploads += 1;
      return store.createMultipartUpload(input);
    },
  };
  await expect(
    stageBytes(runtime, {
      organizationId: owner.organizationId,
      userId: outsider.userId,
    }),
  ).rejects.toMatchObject({ status: 403 });
  expect(createdUploads).toBe(0);
});

test("a user in both organizations cannot promote a stage into the other organization", async () => {
  const first = await createBlobStageOwner();
  const second = await createBlobStageOwner();
  await authenticate(first.owner);
  await authenticate(second.owner);
  await addOrganizationMember({
    actor: second.owner,
    member: first.owner,
    organizationId: second.organizationId,
  });
  const root = await bootstrapRoot(first.owner);
  const document = await createDocument({ owner: first.owner, root });
  const runtime = createServiceTestRuntime();
  const blobId = crypto.randomUUID();
  const { bytes } = await createBlobEnvelopeFixture({
    blobId,
    organizationId: first.organizationId,
  });
  const staged = await stageBytes(runtime, {
    userId: first.userId,
    organizationId: second.organizationId,
    encryptedBytes: bytes,
  });
  const bind = await buildBind({
    blobId,
    document,
    owner: first.owner,
    root,
    stagedBlob: staged,
  });
  await expect(
    bindBlobAttachment(runtime, {
      blobId,
      fingerprint: first.owner.fingerprint,
      request: bind.request,
      sessionId: "organization-storage",
      userId: first.userId,
    }),
  ).rejects.toMatchObject({ status: 404, message: "Blob stage not found" });
  expect(
    await runtime.db.select().from(blobs).where(eq(blobs.id, blobId)),
  ).toEqual([]);
  expect(
    await readBlobObjectBytes(runtime.blobObjectStore, staged.key),
  ).toEqual(bytes);
  expect(
    await runtime.db
      .select()
      .from(blobStages)
      .where(eq(blobStages.id, staged.stageId)),
  ).toHaveLength(1);
});

test("promotion, reads, and GC retries retain the organization key and preserve another organization's bytes", async () => {
  const first = await createBlobStageOwner();
  const second = await createBlobStageOwner();
  await authenticate(first.owner);
  const root = await bootstrapRoot(first.owner);
  const document = await createDocument({ owner: first.owner, root });
  const fake = createFakeS3BlobObjectStore();
  const runtime = createServiceTestRuntime(undefined, {
    blobObjectStore: fake.store,
  });
  const blobId = crypto.randomUUID();
  const { bytes } = await createBlobEnvelopeFixture({
    blobId,
    organizationId: first.organizationId,
  });
  const staged = await stageBytes(
    runtime,
    { ...first, encryptedBytes: bytes },
    fake.putSignedPart,
  );
  const other = await stageBytes(
    runtime,
    { ...second, encryptedBytes: bytes },
    fake.putSignedPart,
  );
  const bind = await buildBind({
    blobId,
    document,
    owner: first.owner,
    root,
    stagedBlob: staged,
  });
  await bindBlobAttachment(runtime, {
    blobId,
    fingerprint: first.owner.fingerprint,
    request: bind.request,
    sessionId: "organization-storage",
    userId: first.userId,
  });
  const [blob] = await runtime.db
    .select()
    .from(blobs)
    .where(eq(blobs.id, blobId));
  expect(blob?.storageKey).toBe(staged.key);
  const read = await getBlobBytes(runtime, { blobId, userId: first.userId });
  expect(
    new Uint8Array(await new Response(read.encryptedBytes).arrayBuffer()),
  ).toEqual(bytes);
  await detachBlobAttachment(runtime, {
    bindingId: bind.binding.bindingId,
    blobId,
    fingerprint: first.owner.fingerprint,
    request: await buildDetach({
      binding: bind.binding,
      document,
      owner: first.owner,
      root,
    }),
    sessionId: "organization-storage",
    userId: first.userId,
  });
  const deletedKeys: string[] = [];
  const store = runtime.blobObjectStore;
  let failDelete = true;
  runtime.blobObjectStore = {
    ...store,
    deleteObject: async (key) => {
      deletedKeys.push(key);
      if (failDelete) throw new Error("object store unavailable");
      await store.deleteObject(key);
    },
  };
  const gc = {
    blobIds: [blobId],
    gracePeriodMs: 0,
    now: new Date(Date.now() + 1000),
  };
  await expect(reclaimDereferencedBlobs(runtime, gc)).rejects.toBeInstanceOf(
    AggregateError,
  );
  const [pending] = await runtime.db
    .select()
    .from(blobAuditObjects)
    .where(eq(blobAuditObjects.blobId, blobId));
  expect(pending).toMatchObject({
    organizationId: first.organizationId,
    liveStorageKey: staged.key,
    objectDeletedAt: null,
  });
  expect(pending?.prunedAt).toBeInstanceOf(Date);
  failDelete = false;
  expect((await reclaimDereferencedBlobs(runtime, gc)).deletedObjectCount).toBe(
    1,
  );
  expect(deletedKeys).toEqual([staged.key, staged.key]);
  expect(await readBlobObjectText(store, staged.key)).toBeNull();
  expect(await readBlobObjectBytes(store, other.key)).toEqual(bytes);
});

test("expiry cleanup aborts and deletes namespaced stages while retaining unexpired stages", async () => {
  const first = await createBlobStageOwner();
  const second = await createBlobStageOwner();
  const runtime = createServiceTestRuntime();
  const pending = await stageBytes(runtime, { ...first, complete: false });
  const completed = await stageBytes(runtime, first);
  const retained = await stageBytes(runtime, second);
  const store = runtime.blobObjectStore;
  const aborted: string[] = [];
  const deleted: string[] = [];
  runtime.blobObjectStore = {
    ...store,
    abortMultipartUpload: async (input) => {
      aborted.push(input.key);
      return store.abortMultipartUpload(input);
    },
    deleteObject: async (key) => {
      deleted.push(key);
      await store.deleteObject(key);
    },
  };
  for (const stage of [pending, completed]) {
    await runtime.db
      .update(blobStages)
      .set({ expiresAt: new Date(0) })
      .where(eq(blobStages.id, stage.stageId));
  }
  const summary = await cleanupExpiredBlobStages(runtime, { now: new Date(1) });
  expect(summary).toMatchObject({
    abortedMultipartUploads: 1,
    deletedMultipartObjects: 1,
    deletedStages: 2,
    failedStages: 0,
  });
  expect(aborted).toEqual([pending.key]);
  // The aborted stage's key is deleted too, in case a bind had assembled it.
  expect([...deleted].sort()).toEqual([completed.key, pending.key].sort());
  expect(await readBlobObjectBytes(store, retained.key)).toEqual(bytes);
});

test("initiateMultipartBlobStage aborts the upload when stage persistence fails", async () => {
  const store = createMemoryBlobObjectStore();
  const aborted: { readonly key: string; readonly uploadId: string }[] = [];
  const runtime = createServiceTestRuntime(undefined, {
    blobObjectStore: {
      ...store,
      abortMultipartUpload: async (input) => {
        aborted.push(input);
        await store.abortMultipartUpload(input);
      },
    },
  });
  const { userId, organizationId } = await createBlobStageOwner();
  const insertError = new Error("insert failed");
  runtime.db = {
    select: runtime.db.select.bind(runtime.db),
    transaction: async () => {
      throw insertError;
    },
  } as unknown as typeof runtime.db;

  await expect(
    initiateMultipartBlobStage(runtime, {
      organizationId,
      byteLength: bytes.byteLength,
      firstParts: firstPartOf(bytes),
      sha256: sha256Hex(bytes),
      userId,
    }),
  ).rejects.toBe(insertError);
  expect(aborted).toHaveLength(1);
  const abortedUpload = aborted[0];
  expect(abortedUpload).toBeDefined();
  await expect(
    store.createMultipartUpload({ key: abortedUpload?.key ?? "missing" }),
  ).resolves.toHaveProperty("uploadId");
});
