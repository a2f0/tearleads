import { expect, test } from "bun:test";
import {
  deviceSignerName,
  parseArtifactSigner,
  sameArtifactSignerDevice,
} from "./artifactSigner";

const deviceId = "11111111-1111-4111-8111-111111111111";
const otherDeviceId = "22222222-2222-4222-8222-222222222222";
const stateHash = "a".repeat(64);
const otherStateHash = "b".repeat(64);

test("a device signer name round-trips", () => {
  const name = deviceSignerName({ deviceId, stateHash });
  expect(name.length).toBeLessThanOrEqual(128);
  expect(parseArtifactSigner(name)).toEqual({
    kind: "device",
    deviceId,
    stateHash,
  });
});

test("any other name is the root key", () => {
  for (const name of [
    `signing-key:${"b".repeat(64)}`,
    "laptop",
    `device:${deviceId}`,
    `device:${deviceId}:${"a".repeat(63)}`,
    `device:${deviceId}:${"A".repeat(64)}`,
    `device:${deviceId}:${stateHash} `,
    ` device:${deviceId}:${stateHash}`,
    `device:${deviceId}:${stateHash}\n`,
  ]) {
    expect(parseArtifactSigner(name)).toEqual({ kind: "root" });
  }
});

test("a malformed device or state is refused when naming", () => {
  expect(() => deviceSignerName({ deviceId: "laptop", stateHash })).toThrow();
  expect(() => deviceSignerName({ deviceId, stateHash: "abc" })).toThrow();
});

test("sameArtifactSignerDevice matches any two root signer names", () => {
  expect(sameArtifactSignerDevice("root", "root")).toBe(true);
  expect(sameArtifactSignerDevice("root", `signing-key:${stateHash}`)).toBe(
    true,
  );
  expect(sameArtifactSignerDevice(`signing-key:${stateHash}`, "root")).toBe(
    true,
  );
});

test("sameArtifactSignerDevice requires exact device and state-hash match for devices", () => {
  const nameA1 = deviceSignerName({ deviceId, stateHash });
  const nameA2 = deviceSignerName({ deviceId, stateHash: otherStateHash });
  const nameB1 = deviceSignerName({ deviceId: otherDeviceId, stateHash });

  expect(sameArtifactSignerDevice(nameA1, nameA1)).toBe(true);
  expect(sameArtifactSignerDevice(nameA1, nameA2)).toBe(false);
  expect(sameArtifactSignerDevice(nameA1, nameB1)).toBe(false);
  expect(sameArtifactSignerDevice(nameA1, "root")).toBe(false);
  expect(sameArtifactSignerDevice("root", nameA1)).toBe(false);
});
