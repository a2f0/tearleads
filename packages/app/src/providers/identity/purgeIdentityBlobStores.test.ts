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

test("a failed attachment purge still removes the thumbnails, then fails", async () => {
  const opfs = installIdentityDataTestStorage([fingerprint]);
  opfs.failNextRemoval("blobs");
  try {
    await expect(purgeIdentityBlobStores(fingerprint)).rejects.toThrow(
      "Planned OPFS removal failure",
    );
    expect(opfs.blobs).toEqual(new Set([fingerprint]));
    // A retry removes what is left.
    await purgeIdentityBlobStores(fingerprint);
    expect(opfs.blobs.size).toBe(0);
  } finally {
    opfs.restore();
  }
});
