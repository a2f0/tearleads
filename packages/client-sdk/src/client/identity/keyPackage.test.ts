import { describe, expect, test } from "bun:test";
import {
  generateKemSeedAndKeyPair,
  generateSigningSeedAndKeyPair,
  toFingerprint,
} from "@tearleads/crypto";
import { bytesToBase64 } from "@tearleads/encoding";
import { createIdentity } from "./index";
import {
  createIdentityKeyPackage,
  IDENTITY_KEY_PACKAGE_FORMAT,
  parseIdentityKeyPackage,
} from "./keyPackage";

describe("device-backed identity key package (version 2)", () => {
  test("round-trips a valid version 2 key package", async () => {
    const signing = generateSigningSeedAndKeyPair();
    const encapsulation = generateKemSeedAndKeyPair();
    const signingFingerprint = await toFingerprint(signing.signingPublicKey);
    const pkg = await createIdentityKeyPackage({
      encapsulationKeyPair: null,
      rootIdentity: {
        encapsulationPublicKey: encapsulation.publicKey,
        signingFingerprint,
        signingPublicKey: signing.signingPublicKey,
      },
      signingFingerprint,
      signingKeyPair: null,
    });
    expect(pkg.version).toBe(2);
    const parsed = await parseIdentityKeyPackage(pkg);
    expect(parsed.signingKeyPair).toBeNull();
    expect(parsed.encapsulationKeyPair).toBeNull();
    expect(parsed.rootIdentity.signingFingerprint).toBe(signingFingerprint);
    expect(parsed.rootIdentity.signingPublicKey).toEqual(
      signing.signingPublicKey,
    );
    expect(parsed.rootIdentity.encapsulationPublicKey).toEqual(
      encapsulation.publicKey,
    );
  });

  test("rejects a version 2 key package whose signingFingerprint does not match rootSigningPublicKey", async () => {
    const signing = generateSigningSeedAndKeyPair();
    const encapsulation = generateKemSeedAndKeyPair();
    const forgedPackage = {
      createdAt: "2026-12-04T06:00:00.000Z",
      format: IDENTITY_KEY_PACKAGE_FORMAT,
      rootRecoveryPublicKey: bytesToBase64(encapsulation.publicKey),
      rootSigningPublicKey: bytesToBase64(signing.signingPublicKey),
      signingFingerprint: "f".repeat(64),
      version: 2 as const,
    };
    await expect(parseIdentityKeyPackage(forgedPackage)).rejects.toThrow(
      "fingerprint does not match",
    );
  });

  test("refreshSigningFingerprint preserves snapshot identity when fingerprint is unchanged", async () => {
    const identity = createIdentity(
      undefined,
      {
        prepareIdentityChange: () => ({
          commit: () => undefined,
          isCurrent: () => true,
        }),
      },
      () => undefined,
    );
    await identity.setKeyPairs({
      encapsulationKeyPair: generateKemSeedAndKeyPair(),
      signingKeyPair: generateSigningSeedAndKeyPair(),
    });
    const before = identity.snapshot;
    let notifications = 0;
    identity.subscribe(() => {
      notifications += 1;
    });
    const first = await identity.refreshSigningFingerprint();
    const second = await identity.refreshSigningFingerprint();
    expect(first).toBe(before.signingFingerprint);
    expect(second).toBe(before.signingFingerprint);
    expect(identity.snapshot).toBe(before);
    expect(notifications).toBe(0);
  });

  test("setDeviceBackedIdentity and discardRootSecrets do not zero a previously captured snapshot's private keys", async () => {
    const identity = createIdentity(
      undefined,
      {
        prepareIdentityChange: () => ({
          commit: () => undefined,
          isCurrent: () => true,
        }),
      },
      () => undefined,
    );
    const signing = generateSigningSeedAndKeyPair();
    const encapsulation = generateKemSeedAndKeyPair();
    const expectedPrivateKey = new Uint8Array(signing.signingPrivateKey);
    const expectedSecretKey = new Uint8Array(encapsulation.secretKey);
    await identity.setKeyPairs({
      encapsulationKeyPair: encapsulation,
      signingKeyPair: signing,
    });
    const captured = identity.snapshot;
    if (!captured.rootIdentity) throw new Error("expected rootIdentity");

    await identity.setDeviceBackedIdentity(captured.rootIdentity);
    expect(captured.signingKeyPair?.signingPrivateKey).toEqual(
      expectedPrivateKey,
    );
    expect(captured.encapsulationKeyPair?.secretKey).toEqual(expectedSecretKey);

    // Restoring the captured snapshot keeps the real private keys intact.
    await identity.setKeyPairs({
      encapsulationKeyPair: captured.encapsulationKeyPair,
      rootIdentity: captured.rootIdentity,
      seedPhrase: captured.seedPhrase,
      signingFingerprint: captured.signingFingerprint,
      signingKeyPair: captured.signingKeyPair,
    });
    expect(identity.signingKeyPair?.signingPrivateKey).toEqual(
      expectedPrivateKey,
    );
  });
});
