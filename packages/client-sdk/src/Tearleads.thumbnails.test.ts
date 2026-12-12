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
  type TearleadsOptions,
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

/** A client over a fresh database with `photo` projected; torn down after. */
async function withClient(
  name: string,
  options: Partial<TearleadsOptions>,
  run: (sdk: Tearleads) => Promise<void>,
): Promise<void> {
  const { close, execSql } = await createTestExecSql(name);
  const sdk = new Tearleads({
    blobStoreFactory: () => createMemoryBlobStore(),
    database: { execSql, id: name },
    logger: quietLogger,
    thumbnailRenderer: renderer,
    ...options,
  });
  try {
    await projectPhoto(execSql);
    await run(sdk);
  } finally {
    sdk.dispose();
    await close();
  }
}

function importIdentity(sdk: Tearleads, seed: number): Promise<unknown> {
  return sdk.identity.importSeedPhrase(
    createIdentitySeedPhraseFromEntropy(new Uint8Array(32).fill(seed)),
  );
}

/** Holds `photo`'s bytes and asks for a pass that draws them. */
async function holdPhoto(sdk: Tearleads): Promise<void> {
  await sdk.blobs.store.writeBytes("photo", new Uint8Array([7]));
  sdk.thumbnails.requestBackfill();
}

function untilDrawn(sdk: Tearleads, message: string): Promise<void> {
  return waitFor(
    async () => (await sdk.thumbnails.read("photo", "small")) !== null,
    message,
  );
}

test("the client backfills an identity's held attachments into its thumbnail namespace", async () => {
  const stores = new Map<string, BlobStore>();
  const blobStoreFactory = (namespace: string) => {
    const store = createMemoryBlobStore();
    stores.set(namespace, store);
    return store;
  };
  await withClient(
    "tearleads-thumbnails",
    { blobStoreFactory },
    async (sdk) => {
      await importIdentity(sdk, 9);
      const fingerprint = sdk.identity.signingFingerprint;
      if (!fingerprint) throw new Error("Expected an identity.");
      // The identity's pass found the attachment but not its bytes yet.
      await waitFor(
        () => sdk.thumbnails.backfill.status === "idle",
        "Expected the identity's first backfill pass to finish.",
      );
      await holdPhoto(sdk);
      await untilDrawn(sdk, "Expected the requested pass to draw the photo.");
      expect(
        await stores.get(`${fingerprint}.thumbnails`)?.readBytes("photo@small"),
      ).toEqual(new Uint8Array([1]));

      sdk.thumbnails.setEnabled(false);
      expect(sdk.thumbnails.backfill).toEqual({ status: "off" });
      expect(await sdk.thumbnails.read("photo", "large")).not.toBeNull();
    },
  );
});

test("a client started with the setting off draws nothing when its database opens", async () => {
  let renders = 0;
  const counting: BlobThumbnailRenderer = {
    render: async (request) => {
      renders += 1;
      return renderer.render(request);
    },
  };
  await withClient(
    "tearleads-thumbnails-off",
    { thumbnailRenderer: counting, thumbnailsEnabled: false },
    async (sdk) => {
      expect(sdk.thumbnails.enabled).toBe(false);
      await importIdentity(sdk, 8);
      await holdPhoto(sdk);
      expect(sdk.thumbnails.backfill).toEqual({ status: "off" });

      // Turning it on later backfills what was missed.
      sdk.thumbnails.setEnabled(true);
      await untilDrawn(sdk, "Expected turning it on to draw the photo.");
      expect(renders).toBe(1);
    },
  );
});

// The app disposes the client before each identity change and keeps using it.
test("a client disposed for an identity change draws for the next identity", async () => {
  await withClient("tearleads-thumbnails-switch", {}, async (sdk) => {
    await importIdentity(sdk, 5);
    sdk.dispose();
    await importIdentity(sdk, 6);
    await holdPhoto(sdk);
    await untilDrawn(
      sdk,
      "Expected the next identity's pass to draw the photo.",
    );
  });
});
