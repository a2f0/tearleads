import { expect, test } from "bun:test";
import {
  amzDateFromExpiresAt,
  createSignedS3TestStore,
} from "../../test/helpers/blobs/blobObjectStore";
import { createDefaultBlobObjectStore } from "./defaultBlobObjectStore";

test("signs the configured S3 object and prefix for exactly five minutes", async () => {
  const store = createSignedS3TestStore();
  const signed = await store.createDownloadUrl?.({
    key: "organizations/org/blob-stages/key with spaces",
    expiresIn: 300,
  });
  expect(signed).toBeDefined();
  if (!signed) throw new Error("Expected signing support");
  const url = new URL(signed.url);
  expect(url.origin).toBe("https://storage.example.test");
  expect(decodeURIComponent(url.pathname)).toBe(
    "/private-blobs/dev/blobs/organizations/org/blob-stages/key with spaces",
  );
  expect(url.searchParams.get("X-Amz-Expires")).toBe("300");
  expect(url.searchParams.get("X-Amz-SignedHeaders")).toBe("host");
  expect(url.searchParams.get("X-Amz-Signature")).toMatch(/^[a-f0-9]{64}$/u);
  expect(url.searchParams.get("response-cache-control")).toBe("no-store");
  expect(url.searchParams.get("response-content-type")).toBe(
    "application/octet-stream",
  );
  expect(url.searchParams.get("X-Amz-Date")).toBe(
    amzDateFromExpiresAt(signed.expiresAt, 300_000),
  );
  expect(createDefaultBlobObjectStore({}).createDownloadUrl).toBeFunction();
});
