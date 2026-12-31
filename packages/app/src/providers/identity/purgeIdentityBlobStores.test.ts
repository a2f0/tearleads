import { expect, test } from "bun:test";
import { installIdentityDataTestStorage } from "../../../test/helpers/identity/identityDataTestStorage";
import { purgeIdentityBlobStores } from "./purgeIdentityBlobStores";

const fingerprint = "a".repeat(64);

test("removes the identity's per-key OPFS blob namespace", async () => {
  const opfs = installIdentityDataTestStorage([fingerprint]);
  try {
    await purgeIdentityBlobStores(fingerprint);
    expect(opfs.removals).toEqual([`blobs/${fingerprint}`]);
    expect(opfs.blobs.size).toBe(0);
  } finally {
    opfs.restore();
  }
});

test("skips removal when the caller is no longer current", async () => {
  const opfs = installIdentityDataTestStorage([fingerprint]);
  try {
    await purgeIdentityBlobStores(fingerprint, () => false);
    expect(opfs.removals).toEqual([]);
    expect(opfs.blobs).toEqual(new Set([fingerprint]));
  } finally {
    opfs.restore();
  }
});

test("rethrows OPFS removal failures and succeeds on retry", async () => {
  const opfs = installIdentityDataTestStorage([fingerprint]);
  opfs.failNextRemoval("blobs");
  try {
    await expect(purgeIdentityBlobStores(fingerprint)).rejects.toThrow(
      "Planned OPFS removal failure",
    );
    expect(opfs.blobs).toEqual(new Set([fingerprint]));
    await purgeIdentityBlobStores(fingerprint);
    expect(opfs.blobs.size).toBe(0);
  } finally {
    opfs.restore();
  }
});
