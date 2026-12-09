import { expect, test } from "bun:test";
import { deviceSignerName, KeyingVerificationError } from "@tearleads/crypto";
import type { DeviceSignerResolver } from "../trustedUserIdentity";
import { createTestTrustedUserIdentity } from "../trustedUserIdentity/testFixtures";
import {
  accessEventSigner,
  resolveArtifactSignerPublicKey,
  writeHeaderSigner,
} from "./artifactSigner";
import type { ProjectionUserKeyResolver } from "./types";

const rootKey = new Uint8Array([1, 2, 3]);
const deviceKey = new Uint8Array([4, 5, 6]);
const identity = createTestTrustedUserIdentity({
  signingKeyFingerprint: "a".repeat(64),
  signingPublicKey: rootKey,
  userId: "user-1",
});
const deviceId = "11111111-1111-4111-8111-111111111111";
const stateHash = "c".repeat(64);
const deviceName = deviceSignerName({ deviceId, stateHash });

function resolver(deviceSigner?: DeviceSignerResolver) {
  const resolve: ProjectionUserKeyResolver = async (userId) =>
    userId === identity.userId ? identity : null;
  return deviceSigner ? Object.assign(resolve, { deviceSigner }) : resolve;
}

test("any name but a device's resolves the root key", async () => {
  const asked: unknown[] = [];
  const resolve = resolver(async (...input) => {
    asked.push(input);
    return deviceKey;
  });
  for (const name of ["laptop", `signing-key:${"a".repeat(64)}`]) {
    await expect(
      resolveArtifactSignerPublicKey(resolve, {
        deviceName: name,
        signingKeyFingerprint: "a".repeat(64),
        userId: "user-1",
      }),
    ).resolves.toEqual(rootKey);
  }
  expect(asked).toEqual([]);
});

test("a device name resolves that device from the user's chain", async () => {
  const asked: unknown[] = [];
  const resolve = resolver(async (...input) => {
    asked.push(input);
    return deviceKey;
  });
  await expect(
    resolveArtifactSignerPublicKey(resolve, {
      deviceName,
      signingKeyFingerprint: "b".repeat(64),
      userId: "user-1",
    }),
  ).resolves.toBe(deviceKey);
  expect(asked).toEqual([
    [identity, { deviceId, signingKeyFingerprint: "b".repeat(64), stateHash }],
  ]);
});

test("a device-signed artifact fails closed without a chain reader", async () => {
  const error = await resolveArtifactSignerPublicKey(resolver(), {
    deviceName,
    signingKeyFingerprint: "b".repeat(64),
    userId: "user-1",
  }).catch((cause: unknown) => cause);
  expect(error).toBeInstanceOf(KeyingVerificationError);
  expect(error).toHaveProperty("code", "missing_dependency");
});

test("an unknown user resolves no key, whatever the name", async () => {
  const resolve = resolver(async () => deviceKey);
  await expect(
    resolveArtifactSignerPublicKey(resolve, {
      deviceName,
      signingKeyFingerprint: "b".repeat(64),
      userId: "user-2",
    }),
  ).resolves.toBeNull();
});

test("an event and a header name their signers by their own fields", () => {
  expect(
    accessEventSigner({
      signerDeviceId: "event-device",
      signerKeyFingerprint: "event-fingerprint",
      signerUserId: "event-user",
    }),
  ).toEqual({
    deviceName: "event-device",
    signingKeyFingerprint: "event-fingerprint",
    userId: "event-user",
  });
  expect(
    writeHeaderSigner({
      writerDeviceId: "header-device",
      writerKeyFingerprint: "header-fingerprint",
      writerUserId: "header-user",
    }),
  ).toEqual({
    deviceName: "header-device",
    signingKeyFingerprint: "header-fingerprint",
    userId: "header-user",
  });
});
