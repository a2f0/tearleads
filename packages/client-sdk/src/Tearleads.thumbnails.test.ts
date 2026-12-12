import { expect, test } from "bun:test";
import { createIdentitySeedPhraseFromEntropy } from "@tearleads/crypto";
import { createTestExecSql } from "@tearleads/test-utils";
import { quietLogger } from "../test/helpers/data/clientTestSupport";
import { waitFor } from "../test/helpers/data/waitFor";
import {
  type BlobStore,
  type BlobThumbnailRenderer,
  createMemoryBlobStore,
  Tearleads,
} from ".";
import { sqlDocumentsPersistence } from "./data/persistence/documents/documentsPersistence";
import type { ExecSql } from "./data/sqlite/sqlSchema";

/** A committed PNG attachment stored as `photo`, its bytes not yet held. */
async function projectPhoto(execSql: ExecSql): Promise<void> {
  await sqlDocumentsPersistence.ensureSchema(execSql);
  await execSql(
    `INSERT INTO document_attachment_blob_projection (
      local_id, slot_id, storage_key, mime_type, byte_length, content_sha256,
      updated_at
    ) VALUES ('doc', 'slot', 'photo', 'image/png', 1, hex(zeroblob(32)), '')`,
  );
}

const renderer: BlobThumbnailRenderer = {
  render: async ({ edges }) => ({
    images: edges.map(() => new Uint8Array([1])),
    mimeType: "image/webp",
  }),
};

test("the client backfills an identity's held attachments into its thumbnail namespace", async () => {
  const { close, execSql } = await createTestExecSql("tearleads-thumbnails");
  const stores = new Map<string, BlobStore>();
  const sdk = new Tearleads({
    blobStoreFactory: (namespace) => {
      const store = createMemoryBlobStore();
      stores.set(namespace, store);
      return store;
    },
    database: { execSql, id: "tearleads-thumbnails" },
    logger: quietLogger,
    thumbnailRenderer: renderer,
  });
  try {
    await projectPhoto(execSql);
    await sdk.identity.importSeedPhrase(
      createIdentitySeedPhraseFromEntropy(new Uint8Array(32).fill(9)),
    );
    const fingerprint = sdk.identity.signingFingerprint;
    if (!fingerprint) throw new Error("Expected an identity.");
    // The identity's pass found the attachment but not its bytes yet.
    await waitFor(
      () => sdk.thumbnails.backfill.status === "idle",
      "Expected the identity's first backfill pass to finish.",
    );
    await sdk.blobs.store.writeBytes("photo", new Uint8Array([7]));
    sdk.thumbnails.requestBackfill();

    await waitFor(
      async () => (await sdk.thumbnails.read("photo", "small")) !== null,
      "Expected the requested pass to draw the held attachment.",
    );
    expect(
      await stores.get(`${fingerprint}.thumbnails`)?.readBytes("photo@small"),
    ).toEqual(new Uint8Array([1]));

    sdk.thumbnails.setEnabled(false);
    expect(sdk.thumbnails.backfill).toEqual({ status: "off" });
    expect(await sdk.thumbnails.read("photo", "large")).not.toBeNull();
  } finally {
    sdk.dispose();
    await close();
  }
});

test("a client started with the setting off draws nothing when its database opens", async () => {
  const { close, execSql } = await createTestExecSql(
    "tearleads-thumbnails-off",
  );
  let renders = 0;
  const sdk = new Tearleads({
    blobStoreFactory: () => createMemoryBlobStore(),
    database: { execSql, id: "tearleads-thumbnails-off" },
    logger: quietLogger,
    thumbnailRenderer: {
      render: async (request) => {
        renders += 1;
        return renderer.render(request);
      },
    },
    thumbnailsEnabled: false,
  });
  try {
    await projectPhoto(execSql);
    expect(sdk.thumbnails.enabled).toBe(false);
    await sdk.identity.importSeedPhrase(
      createIdentitySeedPhraseFromEntropy(new Uint8Array(32).fill(8)),
    );
    await sdk.blobs.store.writeBytes("photo", new Uint8Array([7]));
    sdk.thumbnails.requestBackfill();
    expect(sdk.thumbnails.backfill).toEqual({ status: "off" });

    // Turning it on later backfills what was missed.
    sdk.thumbnails.setEnabled(true);
    await waitFor(
      async () => (await sdk.thumbnails.read("photo", "small")) !== null,
      "Expected turning the setting on to draw the held attachment.",
    );
    expect(renders).toBe(1);
  } finally {
    sdk.dispose();
    await close();
  }
});

// The app disposes the client before each identity change and keeps using it.
test("a client disposed for an identity change draws for the next identity", async () => {
  const { close, execSql } = await createTestExecSql(
    "tearleads-thumbnails-switch",
  );
  const sdk = new Tearleads({
    blobStoreFactory: () => createMemoryBlobStore(),
    database: { execSql, id: "tearleads-thumbnails-switch" },
    logger: quietLogger,
    thumbnailRenderer: renderer,
  });
  try {
    await projectPhoto(execSql);
    await sdk.identity.importSeedPhrase(
      createIdentitySeedPhraseFromEntropy(new Uint8Array(32).fill(5)),
    );
    sdk.dispose();
    await sdk.identity.importSeedPhrase(
      createIdentitySeedPhraseFromEntropy(new Uint8Array(32).fill(6)),
    );
    await sdk.blobs.store.writeBytes("photo", new Uint8Array([7]));
    sdk.thumbnails.requestBackfill();

    await waitFor(
      async () => (await sdk.thumbnails.read("photo", "small")) !== null,
      "Expected the next identity's backfill to draw the held attachment.",
    );
  } finally {
    sdk.dispose();
    await close();
  }
});
