import { afterEach, expect, mock, spyOn, test } from "bun:test";
import { bytesToBase64 } from "@tearleads/encoding";
import { generateUserDeviceKeys } from "../../identity/userDeviceKeys";
import { userDeviceStateClient } from "../core/userDeviceStateClient";
import {
  parseDevicePairingToken,
  signDevicePairingRequest,
  verifyDevicePairingApprovalTag,
  verifyDevicePairingRequest,
} from "./devicePairing";

/*
 * What device pairing sends into `@tearleads/core`: a request's own fields
 * and nothing its holder keeps beside them, and no text longer than pairing
 * accepts.
 */

afterEach(() => {
  mock.restore();
});

const TOKEN = `tearleads-pair:v1:${"0".repeat(32)}:${"1".repeat(32)}:${"2".repeat(64)}`;

function signedRequest() {
  const device = generateUserDeviceKeys();
  return {
    deviceId: device.deviceId,
    signingPublicKey: bytesToBase64(device.signingKeyPair.signingPublicKey),
    encapsulationPublicKey: bytesToBase64(
      device.encapsulationKeyPair.publicKey,
    ),
    selfSignature: signDevicePairingRequest({
      deviceId: device.deviceId,
      signingPrivateKey: device.signingKeyPair.signingPrivateKey,
      signingPublicKey: device.signingKeyPair.signingPublicKey,
      encapsulationPublicKey: device.encapsulationKeyPair.publicKey,
    }),
  };
}

test("a pairing request crosses as its four fields, whatever holds them", () => {
  const request = signedRequest();
  const crossed = spyOn(userDeviceStateClient, "verifyDevicePairingRequest");
  class Held {
    readonly deviceId = request.deviceId;
    readonly signingPublicKey = request.signingPublicKey;
    readonly encapsulationPublicKey = request.encapsulationPublicKey;
    readonly selfSignature = request.selfSignature;
    readonly pairingNonceHex = "f".repeat(32);
    readonly padding = "x".repeat(100_000);
  }
  // An object that is not plain, with a secret and far more than a request
  // may carry beside it, verifies as the request it holds.
  expect(verifyDevicePairingRequest(new Held())).toBe(true);
  const [sent] = crossed.mock.calls.at(-1) ?? [];
  expect(Object.keys(JSON.parse(sent?.request?.json ?? "{}")).sort()).toEqual([
    "deviceId",
    "encapsulationPublicKey",
    "selfSignature",
    "signingPublicKey",
  ]);
  expect(
    verifyDevicePairingRequest({ ...request, deviceId: crypto.randomUUID() }),
  ).toBe(false);
});

test("pairing text crosses trimmed, and not at all past what pairing accepts", () => {
  const parsed = spyOn(userDeviceStateClient, "parseDevicePairingToken");
  const padding = " ".repeat(1_000_000);
  expect(parseDevicePairingToken(`${padding}${TOKEN}\n`)).toMatchObject({
    pairingId: "0".repeat(32),
  });
  expect(parsed.mock.calls.at(-1)?.[0]?.raw).toBe(TOKEN);
  expect(parseDevicePairingToken("x".repeat(1_000_000))).toBeNull();
  expect(parsed.mock.calls.at(-1)?.[0]?.raw).toBe("");
  expect(parseDevicePairingToken(`${TOKEN}\ud800`)).toBeNull();
  expect(parsed.mock.calls.at(-1)?.[0]?.raw).toBe("");

  const tagged = spyOn(userDeviceStateClient, "devicePairingApprovalTag");
  expect(
    verifyDevicePairingApprovalTag({
      pairingId: "0".repeat(32),
      userId: crypto.randomUUID(),
      rootSigningPublicKey: "s",
      rootRecoveryPublicKey: "r",
      headStateHash: "a".repeat(64),
      pairingNonceHex: "1".repeat(32),
      approvalTag: "a".repeat(1_000_000),
    }),
  ).toBe(false);
  expect(tagged.mock.calls.at(-1)?.[0]?.approvalTag).toBe("");
});
