import { expect, test } from "bun:test";
import { blobThumbnailNamespace } from "@tearleads/client-sdk";
import { installIdentityDataTestStorage } from "../../../test/helpers/identityDataTestStorage";
import { purgeIdentityBlobStores } from "./purgeIdentityBlobStores";

const fingerprint = "a".repeat(64);

test("removes the identity's attachment and thumbnail namespaces", async () => {
  const opfs = installIdentityDataTestStorage([fingerprint]);
  try {
    await purgeIdentityBlobStores(fingerprint);
    expect(opfs.removals).toEqual([
      `blobs/${fingerprint}`,
      `blobs/${blobThumbnailNamespace(fingerprint)}`,
    ]);
    expect(opfs.blobs.size).toBe(0);
  } finally {
    opfs.restore();
  }
});

test("a purge that stops being current leaves the thumbnails alone", async () => {
  let current = true;
  // The identity changes while its attachments are being removed.
  const opfs = installIdentityDataTestStorage([fingerprint], async () => {
    current = false;
  });
  try {
    await purgeIdentityBlobStores(fingerprint, () => current);
    expect(opfs.removals).toEqual([`blobs/${fingerprint}`]);
    expect(opfs.blobs).toEqual(new Set([blobThumbnailNamespace(fingerprint)]));
  } finally {
    opfs.restore();
  }
});
