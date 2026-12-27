import { expect, test } from "bun:test";
import type { EngineDeviceEnrollmentSummary } from "@tearleads/core/engine-wasm";
import {
  generateKemSeedAndKeyPair,
  generateSigningSeedAndKeyPair,
  toFingerprint,
} from "@tearleads/crypto";
import {
  buildSyncCredentialsPayload,
  resolveLiveSyncCallerKeys,
  resolveLiveSyncSigner,
} from "./engineLiveSyncCredentials";

const ROOT = "root-fingerprint";
const crypto = {
  signingFingerprint: ROOT,
  signingKeyPair: generateSigningSeedAndKeyPair(),
};

function signerFor(
  stored: Pick<EngineDeviceEnrollmentSummary, "chainVersion" | "status"> | null,
) {
  const enrollment = stored && {
    chainStateHash: "",
    deviceId: "laptop",
    encapsulationPublicKey: "",
    identityTrustDomain: "https://api.example.test",
    signingPublicKey: "",
    updatedAt: "2026-01-01T00:00:00.000Z",
    userId: "user-1",
    ...stored,
  };
  return resolveLiveSyncSigner(enrollment, crypto, ROOT)?.mode ?? null;
}

test("the root key signs in live sync until a first device is enrolled", () => {
  expect(signerFor(null)).toBe("openRoot");
  expect(signerFor({ chainVersion: 0, status: "pending" })).toBe("openRoot");
  expect(signerFor({ chainVersion: 2, status: "enrolled" })).toBe("enrolled");
});

test("the root key does not sign in live sync after a removal", () => {
  expect(signerFor({ chainVersion: 2, status: "removed" })).toBeNull();
  // The enrollment that takes the place of the removed device is not finished.
  expect(signerFor({ chainVersion: 2, status: "pending" })).toBeNull();
});

test("open root credentials route root signing and recovery keys through openIdentity with no secret strings", async () => {
  const signingKeyPair = generateSigningSeedAndKeyPair();
  const rootKem = generateKemSeedAndKeyPair();
  const extraKem = generateKemSeedAndKeyPair();
  const rootFp = await toFingerprint(signingKeyPair.signingPublicKey);
  const extraKemFp = await toFingerprint(extraKem.publicKey);
  const fullCrypto = {
    encapsulationKeyPair: rootKem,
    signingFingerprint: rootFp,
    signingKeyPair,
    userEncryptionSecretKeys: [rootKem.secretKey, extraKem.secretKey],
  };

  const callerKeys = resolveLiveSyncCallerKeys(fullCrypto, rootFp);
  expect(callerKeys.openRootSigningFingerprint).toBe(rootFp);
  expect(callerKeys.extraEncryptionKeys).toEqual([extraKem.secretKey]);

  // Explicit empty encryption keys do not ask the engine for root unwrap keys.
  expect(
    resolveLiveSyncCallerKeys(
      { ...fullCrypto, userEncryptionSecretKeys: [] },
      rootFp,
    ),
  ).toEqual({
    extraEncryptionKeys: [],
    openRootSigningFingerprint: null,
  });

  const signer = resolveLiveSyncSigner(null, fullCrypto, rootFp);
  expect(signer?.mode).toBe("openRoot");
  if (!signer) throw new Error("expected openRoot signer");

  const payload = await buildSyncCredentialsPayload({
    encryptionKeys: callerKeys.extraEncryptionKeys,
    openRootSigningFingerprint: callerKeys.openRootSigningFingerprint,
    organizationId: "org-1",
    signer,
    userId: "user-1",
  });
  expect(payload.author).toEqual({
    organizationId: "org-1",
    rootSigningKeyFingerprint: rootFp,
    signerDeviceId: `signing-key:${rootFp}`,
    signerUserId: "user-1",
    useOpenRootIdentity: true,
  });
  expect(payload.author).not.toHaveProperty("signerSecretKeyBase64");
  expect(payload.callerKeys).toEqual({
    rootSigningKeyFingerprint: rootFp,
    useOpenRootIdentity: true,
    userSecretKeysByFingerprint: {
      [extraKemFp]: expect.any(String),
    },
  });
});
