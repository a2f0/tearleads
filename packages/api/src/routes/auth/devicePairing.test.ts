import { beforeAll, describe, expect, test } from "bun:test";
import {
  computeDevicePairingApprovalTag,
  computeDevicePairingCommitment,
  createDevicePairingNonceHex,
  generateUserDeviceKeys,
  signDevicePairingRequest,
  verifyDevicePairingApprovalTag,
} from "@tearleads/crypto";
import { bytesToBase64 } from "@tearleads/encoding";
import { createTestUser } from "@tearleads/test-utils";
import { devicePairingWireHeaderNames } from "@tearleads/validators/operation";
import { registerAndAuthenticate } from "../../../test/helpers/registerUser";
import { commitDeviceChange } from "../../../test/helpers/userDeviceChain";
import { routeApp } from "../../routeApp";
import { DEVICE_PAIRING_RATE_LIMIT_MAX_REQUESTS } from "../../services/auth/devicePairing";

const alice = createTestUser();
const bob = createTestUser();

beforeAll(async () => {
  await registerAndAuthenticate(alice);
  await registerAndAuthenticate(bob);
});

function buildPairingRequest(device = generateUserDeviceKeys()) {
  const signingPublicKey = bytesToBase64(
    device.signingKeyPair.signingPublicKey,
  );
  const encapsulationPublicKey = bytesToBase64(
    device.encapsulationKeyPair.publicKey,
  );
  const selfSignature = signDevicePairingRequest({
    deviceId: device.deviceId,
    signingPrivateKey: device.signingKeyPair.signingPrivateKey,
    signingPublicKey: device.signingKeyPair.signingPublicKey,
    encapsulationPublicKey: device.encapsulationKeyPair.publicKey,
  });
  return {
    device,
    body: {
      deviceId: device.deviceId,
      encapsulationPublicKey,
      selfSignature,
      signingPublicKey,
    },
  };
}

function createPairingRequest(
  body: unknown,
  headers: Record<string, string> = {},
) {
  return routeApp.fetch(
    new Request("http://localhost/auth/device-pairing", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        ...headers,
      },
      body: JSON.stringify(body),
    }),
  );
}

describe("auth device pairing rendezvous routes", () => {
  test("full mutually-authenticated pairing flow succeeds and is single-use", async () => {
    const { device, body } = buildPairingRequest();
    const createRes = await createPairingRequest(body, {
      "x-forwarded-for": "198.51.100.1",
    });
    expect(createRes.status).toBe(200);
    expect(createRes.headers.get("cache-control")).toBe("private, no-store");
    const created = (await createRes.json()) as {
      expiresAt: string;
      pairingId: string;
      statusToken: string;
    };
    expect(created.pairingId).toMatch(/^[0-9a-f]{32}$/);
    expect(created.statusToken).toMatch(/^[0-9a-f]{64}$/);

    // New device polls while pending.
    const pendingRes = await routeApp.fetch(
      new Request(
        `http://localhost/auth/device-pairing/${created.pairingId}/status`,
        {
          headers: {
            [devicePairingWireHeaderNames.statusToken]: created.statusToken,
          },
        },
      ),
    );
    expect(pendingRes.status).toBe(200);
    expect(await pendingRes.json()).toEqual({
      expiresAt: created.expiresAt,
      pairingId: created.pairingId,
      status: "pending",
    });

    // Existing authenticated device inspects the pending request.
    const getRes = await routeApp.fetch(
      new Request(`http://localhost/auth/device-pairing/${created.pairingId}`, {
        headers: { authorization: `Bearer ${alice.token}` },
      }),
    );
    expect(getRes.status).toBe(200);
    const fetched = (await getRes.json()) as {
      deviceId: string;
      encapsulationPublicKey: string;
      expiresAt: string;
      pairingId: string;
      selfSignature: string;
      signingPublicKey: string;
    };
    expect(fetched.deviceId).toBe(device.deviceId);
    expect(
      computeDevicePairingCommitment({
        deviceId: fetched.deviceId,
        encapsulationPublicKey: fetched.encapsulationPublicKey,
        pairingId: fetched.pairingId,
        signingPublicKey: fetched.signingPublicKey,
      }),
    ).toBe(
      computeDevicePairingCommitment({
        deviceId: device.deviceId,
        encapsulationPublicKey: body.encapsulationPublicKey,
        pairingId: created.pairingId,
        signingPublicKey: body.signingPublicKey,
      }),
    );

    // Existing device commits the new device onto Alice's chain.
    const { stateHash } = await commitDeviceChange(alice, {
      add: device,
      signedAt: "2026-12-04T03:00:00.000Z",
    });

    const pairingNonceHex = createDevicePairingNonceHex();
    const rootSigningPublicKey = bytesToBase64(alice.signing.signingPublicKey);
    const rootRecoveryPublicKey = bytesToBase64(alice.kem.publicKey);
    const approvalTag = computeDevicePairingApprovalTag({
      headStateHash: stateHash,
      pairingId: created.pairingId,
      pairingNonceHex,
      rootRecoveryPublicKey,
      rootSigningPublicKey,
      userId: alice.userId,
    });

    const completeBody = {
      approvalTag,
      headStateHash: stateHash,
      rootRecoveryPublicKey,
      rootSigningPublicKey,
      userId: alice.userId,
    };

    const completeRes = await routeApp.fetch(
      new Request(
        `http://localhost/auth/device-pairing/${created.pairingId}/complete`,
        {
          method: "POST",
          headers: {
            authorization: `Bearer ${alice.token}`,
            "content-type": "application/json",
          },
          body: JSON.stringify(completeBody),
        },
      ),
    );
    expect(completeRes.status).toBe(200);
    expect(await completeRes.json()).toEqual({
      pairingId: created.pairingId,
      status: "completed",
    });

    // Single-use: second complete and second GET fail.
    const replayCompleteRes = await routeApp.fetch(
      new Request(
        `http://localhost/auth/device-pairing/${created.pairingId}/complete`,
        {
          method: "POST",
          headers: {
            authorization: `Bearer ${alice.token}`,
            "content-type": "application/json",
          },
          body: JSON.stringify(completeBody),
        },
      ),
    );
    expect(replayCompleteRes.status).toBe(404);

    const afterCompleteGet = await routeApp.fetch(
      new Request(`http://localhost/auth/device-pairing/${created.pairingId}`, {
        headers: { authorization: `Bearer ${alice.token}` },
      }),
    );
    expect(afterCompleteGet.status).toBe(404);

    // New device polls status and verifies approvalTag with its local nonce.
    const completedRes = await routeApp.fetch(
      new Request(
        `http://localhost/auth/device-pairing/${created.pairingId}/status`,
        {
          headers: {
            [devicePairingWireHeaderNames.statusToken]: created.statusToken,
          },
        },
      ),
    );
    expect(completedRes.status).toBe(200);
    const completed = (await completedRes.json()) as {
      approvalTag: string;
      headStateHash: string;
      pairingId: string;
      rootRecoveryPublicKey: string;
      rootSigningPublicKey: string;
      status: "completed";
      userId: string;
    };
    expect(completed.status).toBe("completed");
    expect(completed.userId).toBe(alice.userId);
    expect(
      verifyDevicePairingApprovalTag({
        approvalTag: completed.approvalTag,
        headStateHash: completed.headStateHash,
        pairingId: completed.pairingId,
        pairingNonceHex,
        rootRecoveryPublicKey: completed.rootRecoveryPublicKey,
        rootSigningPublicKey: completed.rootSigningPublicKey,
        userId: completed.userId,
      }),
    ).toBe(true);

    // Initiating device cleans up the session.
    const cancelRes = await routeApp.fetch(
      new Request(`http://localhost/auth/device-pairing/${created.pairingId}`, {
        method: "DELETE",
        headers: {
          [devicePairingWireHeaderNames.statusToken]: created.statusToken,
        },
      }),
    );
    expect(cancelRes.status).toBe(200);

    const afterDeleteStatus = await routeApp.fetch(
      new Request(
        `http://localhost/auth/device-pairing/${created.pairingId}/status`,
        {
          headers: {
            [devicePairingWireHeaderNames.statusToken]: created.statusToken,
          },
        },
      ),
    );
    expect(afterDeleteStatus.status).toBe(404);
  });

  test("rejects invalid self-signature, unauthenticated access, wrong status token, and forged completion", async () => {
    // 1. Invalid self-signature is rejected with 400.
    const { body: badBody } = buildPairingRequest();
    const other = generateUserDeviceKeys();
    const badCreateRes = await createPairingRequest(
      {
        ...badBody,
        encapsulationPublicKey: bytesToBase64(
          other.encapsulationKeyPair.publicKey,
        ),
      },
      { "x-forwarded-for": "198.51.100.2" },
    );
    expect(badCreateRes.status).toBe(400);

    // Create a legitimate pending session for negative authorization checks.
    const { device, body } = buildPairingRequest();
    const createRes = await createPairingRequest(body, {
      "x-forwarded-for": "198.51.100.2",
    });
    expect(createRes.status).toBe(200);
    const { pairingId, statusToken } = (await createRes.json()) as {
      pairingId: string;
      statusToken: string;
    };

    // 2. Unauthenticated GET and POST /complete are rejected with 401.
    expect(
      (
        await routeApp.fetch(
          new Request(`http://localhost/auth/device-pairing/${pairingId}`),
        )
      ).status,
    ).toBe(401);
    expect(
      (
        await routeApp.fetch(
          new Request(
            `http://localhost/auth/device-pairing/${pairingId}/complete`,
            {
              method: "POST",
              headers: { "content-type": "application/json" },
              body: JSON.stringify({}),
            },
          ),
        )
      ).status,
    ).toBe(401);

    // 3. Missing or wrong X-Pairing-Status-Token is rejected.
    expect(
      (
        await routeApp.fetch(
          new Request(
            `http://localhost/auth/device-pairing/${pairingId}/status`,
          ),
        )
      ).status,
    ).toBe(400);
    expect(
      (
        await routeApp.fetch(
          new Request(
            `http://localhost/auth/device-pairing/${pairingId}/status`,
            {
              headers: {
                [devicePairingWireHeaderNames.statusToken]: "f".repeat(64),
              },
            },
          ),
        )
      ).status,
    ).toBe(404);
    expect(
      (
        await routeApp.fetch(
          new Request(`http://localhost/auth/device-pairing/${pairingId}`, {
            method: "DELETE",
            headers: {
              [devicePairingWireHeaderNames.statusToken]: "f".repeat(64),
            },
          }),
        )
      ).status,
    ).toBe(404);

    // 4. Completing for another user returns 403.
    const wrongUserRes = await routeApp.fetch(
      new Request(
        `http://localhost/auth/device-pairing/${pairingId}/complete`,
        {
          method: "POST",
          headers: {
            authorization: `Bearer ${bob.token}`,
            "content-type": "application/json",
          },
          body: JSON.stringify({
            approvalTag: "a".repeat(64),
            headStateHash: "b".repeat(64),
            rootRecoveryPublicKey: bytesToBase64(alice.kem.publicKey),
            rootSigningPublicKey: bytesToBase64(alice.signing.signingPublicKey),
            userId: alice.userId,
          }),
        },
      ),
    );
    expect(wrongUserRes.status).toBe(403);

    // 5. Completing with mismatched root public keys returns 400.
    const wrongRootRes = await routeApp.fetch(
      new Request(
        `http://localhost/auth/device-pairing/${pairingId}/complete`,
        {
          method: "POST",
          headers: {
            authorization: `Bearer ${alice.token}`,
            "content-type": "application/json",
          },
          body: JSON.stringify({
            approvalTag: "a".repeat(64),
            headStateHash: "b".repeat(64),
            rootRecoveryPublicKey: bytesToBase64(bob.kem.publicKey),
            rootSigningPublicKey: bytesToBase64(bob.signing.signingPublicKey),
            userId: alice.userId,
          }),
        },
      ),
    );
    expect(wrongRootRes.status).toBe(400);

    // 6. Completing before committing the device to the chain returns 409.
    const uncommittedRes = await routeApp.fetch(
      new Request(
        `http://localhost/auth/device-pairing/${pairingId}/complete`,
        {
          method: "POST",
          headers: {
            authorization: `Bearer ${alice.token}`,
            "content-type": "application/json",
          },
          body: JSON.stringify({
            approvalTag: "a".repeat(64),
            headStateHash: "b".repeat(64),
            rootRecoveryPublicKey: bytesToBase64(alice.kem.publicKey),
            rootSigningPublicKey: bytesToBase64(alice.signing.signingPublicKey),
            userId: alice.userId,
          }),
        },
      ),
    );
    expect(uncommittedRes.status).toBe(409);

    // Session is still intact after rejected attempts and can be cancelled.
    const cancelRes = await routeApp.fetch(
      new Request(`http://localhost/auth/device-pairing/${pairingId}`, {
        method: "DELETE",
        headers: {
          [devicePairingWireHeaderNames.statusToken]: statusToken,
        },
      }),
    );
    expect(cancelRes.status).toBe(200);
    expect(device.deviceId).toBeTruthy();
  });

  test("rate-limits unauthenticated pairing creation per client IP", async () => {
    const { body } = buildPairingRequest();
    const headers = { "x-forwarded-for": "203.0.113.77" };
    for (
      let attempt = 0;
      attempt < DEVICE_PAIRING_RATE_LIMIT_MAX_REQUESTS;
      attempt += 1
    ) {
      const response = await createPairingRequest(body, headers);
      expect(response.status).toBe(200);
    }
    const throttled = await createPairingRequest(body, headers);
    expect(throttled.status).toBe(429);
  });

  test("concurrent completions allow only one winner via atomic consumption", async () => {
    const { device, body } = buildPairingRequest();
    const createRes = await createPairingRequest(body, {
      "x-forwarded-for": "198.51.100.3",
    });
    expect(createRes.status).toBe(200);
    const { pairingId } = (await createRes.json()) as { pairingId: string };
    const { stateHash } = await commitDeviceChange(alice, {
      add: device,
      signedAt: "2026-12-04T03:05:00.000Z",
    });
    const completeBody = {
      approvalTag: "d".repeat(64),
      headStateHash: stateHash,
      rootRecoveryPublicKey: bytesToBase64(alice.kem.publicKey),
      rootSigningPublicKey: bytesToBase64(alice.signing.signingPublicKey),
      userId: alice.userId,
    };
    const sendComplete = () =>
      routeApp.fetch(
        new Request(
          `http://localhost/auth/device-pairing/${pairingId}/complete`,
          {
            method: "POST",
            headers: {
              authorization: `Bearer ${alice.token}`,
              "content-type": "application/json",
            },
            body: JSON.stringify(completeBody),
          },
        ),
      );
    const [first, second] = await Promise.all([sendComplete(), sendComplete()]);
    const statuses = [first.status, second.status].sort((a, b) => a - b);
    expect(statuses[0]).toBe(200);
    expect(statuses[1] === 404 || statuses[1] === 409).toBe(true);
  });
});
