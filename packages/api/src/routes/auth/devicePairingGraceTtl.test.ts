import { beforeAll, describe, expect, test } from "bun:test";
import {
  generateUserDeviceKeys,
  signDevicePairingRequest,
} from "@tearleads/crypto";
import { bytesToBase64 } from "@tearleads/encoding";
import { createTestUser } from "@tearleads/test-utils";
import { devicePairingWireHeaderNames } from "@tearleads/validators/operation";
import { commitDeviceChange } from "../../../test/helpers/auth/userDeviceChain";
import { registerAndAuthenticate } from "../../../test/helpers/registerUser";
import { get, set } from "../../adapters/keyValueStore";
import { routeApp } from "../../routeApp";

const alice = createTestUser();

beforeAll(async () => {
  await registerAndAuthenticate(alice);
});

describe("auth device pairing completed grace window", () => {
  test("extends completed pairing status TTL by a minimum 60-second grace window when approved near expiry", async () => {
    const device = generateUserDeviceKeys();
    const createRes = await routeApp.fetch(
      new Request("http://localhost/auth/device-pairing", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          deviceId: device.deviceId,
          encapsulationPublicKey: bytesToBase64(
            device.encapsulationKeyPair.publicKey,
          ),
          sealedDescriptor: null,
          selfSignature: signDevicePairingRequest({
            deviceId: device.deviceId,
            encapsulationPublicKey: device.encapsulationKeyPair.publicKey,
            signingPrivateKey: device.signingKeyPair.signingPrivateKey,
            signingPublicKey: device.signingKeyPair.signingPublicKey,
          }),
          signingPublicKey: bytesToBase64(
            device.signingKeyPair.signingPublicKey,
          ),
        }),
      }),
      { directClientIp: "198.51.100.44" },
    );
    expect(createRes.status).toBe(200);
    const { pairingId, statusToken } = (await createRes.json()) as {
      pairingId: string;
      statusToken: string;
    };

    const kvKey = `device-pairing:pending:${pairingId}`;
    const raw = await get(kvKey);
    if (!raw) throw new Error("expected pending KV record");
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    const nearExpiry = new Date(Date.now() + 2_000).toISOString();
    await set(kvKey, JSON.stringify({ ...parsed, expiresAt: nearExpiry }), 30);

    const { stateHash } = await commitDeviceChange(alice, {
      add: device,
      signedAt: "2026-12-04T03:06:00.000Z",
    });
    const completedAt = Date.now();
    const completeRes = await routeApp.fetch(
      new Request(
        `http://localhost/auth/device-pairing/${pairingId}/complete`,
        {
          method: "POST",
          headers: {
            authorization: `Bearer ${alice.token}`,
            "content-type": "application/json",
          },
          body: JSON.stringify({
            approvalTag: "e".repeat(64),
            headStateHash: stateHash,
            rootRecoveryPublicKey: bytesToBase64(alice.kem.publicKey),
            rootSigningPublicKey: bytesToBase64(alice.signing.signingPublicKey),
            userId: alice.userId,
          }),
        },
      ),
    );
    expect(completeRes.status).toBe(200);

    const statusRes = await routeApp.fetch(
      new Request(`http://localhost/auth/device-pairing/${pairingId}/status`, {
        headers: {
          [devicePairingWireHeaderNames.statusToken]: statusToken,
        },
      }),
    );
    expect(statusRes.status).toBe(200);
    const statusBody = (await statusRes.json()) as {
      expiresAt: string;
      status: string;
    };
    expect(statusBody.status).toBe("completed");
    expect(
      Date.parse(statusBody.expiresAt) - completedAt,
    ).toBeGreaterThanOrEqual(55_000);
  });
});
