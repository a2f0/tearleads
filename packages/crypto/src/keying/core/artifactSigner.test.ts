import { expect, test } from "bun:test";
import { deviceSignerName, sameArtifactSignerDevice } from "./artifactSigner";

const DEVICE_A = "11111111-1111-4111-8111-111111111111";
const DEVICE_B = "22222222-2222-4222-8222-222222222222";
const HASH_1 = "a".repeat(64);
const HASH_2 = "b".repeat(64);

test("sameArtifactSignerDevice matches any two root signer names", () => {
  expect(sameArtifactSignerDevice("root", "root")).toBe(true);
  expect(sameArtifactSignerDevice("root", `signing-key:${HASH_1}`)).toBe(true);
  expect(sameArtifactSignerDevice(`signing-key:${HASH_1}`, "root")).toBe(true);
});

test("sameArtifactSignerDevice requires exact device and state-hash match for devices", () => {
  const nameA1 = deviceSignerName({ deviceId: DEVICE_A, stateHash: HASH_1 });
  const nameA2 = deviceSignerName({ deviceId: DEVICE_A, stateHash: HASH_2 });
  const nameB1 = deviceSignerName({ deviceId: DEVICE_B, stateHash: HASH_1 });

  expect(sameArtifactSignerDevice(nameA1, nameA1)).toBe(true);
  expect(sameArtifactSignerDevice(nameA1, nameA2)).toBe(false);
  expect(sameArtifactSignerDevice(nameA1, nameB1)).toBe(false);
  expect(sameArtifactSignerDevice(nameA1, "root")).toBe(false);
  expect(sameArtifactSignerDevice("root", nameA1)).toBe(false);
});
