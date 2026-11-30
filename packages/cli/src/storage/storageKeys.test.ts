import { expect, test } from "bun:test";
import { deriveStorageKey } from "./storageKeys";

const hex = (bytes: Uint8Array) => Buffer.from(bytes).toString("hex");
const signingPrivateKey = new Uint8Array(64).fill(7);

test("a store key is HKDF-SHA-256 of the signing key under fixed labels", async () => {
  // HKDF(SHA-256, ikm = 64 bytes of 0x07,
  //   salt = "tearleads.cli.local-storage.hkdf-salt.v1",
  //   info = "tearleads.cli.local-storage.sqlite-key.v1:production", 32 bytes),
  // computed with @noble/hashes. A change here orphans every existing store.
  expect(
    hex(
      await deriveStorageKey({
        purpose: "sqlite",
        signingPrivateKey,
        target: "production",
      }),
    ),
  ).toBe("989885c181f29d652e1b9b7a8e25e99d77af5ec2c9d2df2d182f0be138b5d3fd");
});

test("each identity, target, and use gets its own key", async () => {
  const production = await deriveStorageKey({
    purpose: "sqlite",
    signingPrivateKey,
    target: "production",
  });
  const staging = await deriveStorageKey({
    purpose: "sqlite",
    signingPrivateKey,
    target: "staging",
  });
  const otherIdentity = await deriveStorageKey({
    purpose: "sqlite",
    signingPrivateKey: new Uint8Array(64).fill(8),
    target: "production",
  });

  const blobs = await deriveStorageKey({
    purpose: "blobs",
    signingPrivateKey,
    target: "production",
  });

  expect(production).toHaveLength(32);
  expect(
    new Set([production, staging, otherIdentity, blobs].map(hex)).size,
  ).toBe(4);
});
