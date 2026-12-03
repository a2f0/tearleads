import { expect, test } from "bun:test";
import { deviceSignerName, parseArtifactSigner } from "./artifactSigner";

const deviceId = "11111111-1111-4111-8111-111111111111";
const stateHash = "a".repeat(64);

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
