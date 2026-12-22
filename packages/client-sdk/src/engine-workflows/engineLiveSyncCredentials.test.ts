import { expect, test } from "bun:test";
import type { EngineDeviceEnrollmentSummary } from "@tearleads/core/engine-wasm";
import { generateSigningSeedAndKeyPair } from "@tearleads/crypto";
import { resolveLiveSyncSigner } from "./engineLiveSyncCredentials";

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
  expect(signerFor(null)).toBe("explicit");
  expect(signerFor({ chainVersion: 0, status: "pending" })).toBe("explicit");
  expect(signerFor({ chainVersion: 2, status: "enrolled" })).toBe("enrolled");
});

test("the root key does not sign in live sync after a removal", () => {
  expect(signerFor({ chainVersion: 2, status: "removed" })).toBeNull();
  // The enrollment that takes the place of the removed device is not finished.
  expect(signerFor({ chainVersion: 2, status: "pending" })).toBeNull();
});
