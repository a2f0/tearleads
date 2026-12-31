import { expect, test } from "bun:test";
import type { EngineDeviceEnrollmentSummary } from "@tearleads/core/engine-wasm";
import { isAwaitingUserEncryptionKeysForRuntime } from "./userEncryptionKeyReadiness";

function makeEnrollment(
  status: EngineDeviceEnrollmentSummary["status"],
  keyEpochCount: number,
  contactsSystemSlotV2: string | null = status === "enrolled"
    ? "sys_v1_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
    : null,
): EngineDeviceEnrollmentSummary {
  return {
    chainStateHash: "hash-1",
    chainVersion: status === "pending" ? 0 : 1,
    contactsSystemSlotV2,
    deviceId: "dev-1",
    encapsulationPublicKey: "enc-pub",
    identityTrustDomain: "https://api.test",
    keyEpochCount,
    keyRotationMarked: false,
    signingPublicKey: "sig-pub",
    status,
    updatedAt: "2026-12-29T00:00:00Z",
    userId: "user-1",
  };
}

test("waits while Rust-engine device enrollment is unloaded, pending, missing, or lacks contactsSystemSlotV2", () => {
  const base = {
    apiBaseUrl: "https://api.test",
    engineClient: {},
    runtime: {
      auth: { isAuthenticated: true, userId: "user-1" },
      crypto: {},
    },
  };

  expect(
    isAwaitingUserEncryptionKeysForRuntime({
      ...base,
      engineEnrollment: { enrollment: null, loaded: false },
    }),
  ).toBe(true);
  expect(
    isAwaitingUserEncryptionKeysForRuntime({
      ...base,
      engineEnrollment: {
        enrollment: makeEnrollment("pending", 0),
        loaded: true,
      },
    }),
  ).toBe(true);
  expect(
    isAwaitingUserEncryptionKeysForRuntime({
      ...base,
      engineEnrollment: {
        enrollment: makeEnrollment("enrolled", 1),
        loaded: true,
      },
    }),
  ).toBe(false);
  expect(
    isAwaitingUserEncryptionKeysForRuntime({
      ...base,
      engineEnrollment: {
        enrollment: makeEnrollment("enrolled", 1, null),
        loaded: true,
      },
    }),
  ).toBe(true);
  expect(
    isAwaitingUserEncryptionKeysForRuntime({
      ...base,
      engineEnrollment: { enrollment: null, loaded: true },
    }),
  ).toBe(true);
});
