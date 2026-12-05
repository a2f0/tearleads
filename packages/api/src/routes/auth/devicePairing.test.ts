import { beforeAll, describe, expect, test } from "bun:test";
import {
  computeDevicePairingApprovalTag,
  computeDevicePairingCommitment,
  createDevicePairingNonceHex,
  generateUserDeviceKeys,
  sealDevicePairingDescriptor,
  signDevicePairingRequest,
  verifyDevicePairingApprovalTag,
} from "@tearleads/crypto";
import { bytesToBase64 } from "@tearleads/encoding";
import { createTestUser } from "@tearleads/test-utils";
import { devicePairingWireHeaderNames } from "@tearleads/validators/operation";
import { fetchUserDeviceChain } from "../../../test/helpers/api";
import { registerAndAuthenticate } from "../../../test/helpers/registerUser";
import { commitDeviceChange } from "../../../test/helpers/userDeviceChain";
import { routeApp } from "../../routeApp";
import { DEVICE_PAIRING_RATE_LIMIT_MAX_REQUESTS } from "../../services/auth/devicePairing";

const alice = createTestUser();
const bob = createTestUser();
const carol = createTestUser();

beforeAll(async () => {
  await registerAndAuthenticate(alice);
  await registerAndAuthenticate(bob);
  await registerAndAuthenticate(carol);
});

function buildPairingRequest(
  device = generateUserDeviceKeys(),
  sealedDescriptor: string | null = null,
) {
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
      sealedDescriptor,
      selfSignature,
      signingPublicKey,
    },
  };
}

function createPairingRequest(body: unknown, directClientIp?: string) {
  return routeApp.fetch(
    new Request("http://localhost/auth/device-pairing", {
      method: "POST",
      headers: {
        "content-type": "application/json",
      },
      body: JSON.stringify(body),
    }),
    directClientIp ? { directClientIp } : undefined,
  );
}

function postCompletePairing(
  pairingId: string,
  token: string | null,
  body: unknown,
) {
  return routeApp.fetch(
    new Request(`http://localhost/auth/device-pairing/${pairingId}/complete`, {
      method: "POST",
      headers: {
        ...(token ? { authorization: `Bearer ${token}` } : {}),
        "content-type": "application/json",
      },
      body: JSON.stringify(body),
    }),
  );
}

describe("auth device pairing rendezvous routes", () => {
  test("full mutually-authenticated pairing flow succeeds and is single-use", async () => {
    const newDevice = generateUserDeviceKeys();
    const sealedDescriptor = await sealDevicePairingDescriptor({
      deviceId: newDevice.deviceId,
      descriptor: { os: "iOS 19.1", platform: "ios" },
      pairingNonceHex: createDevicePairingNonceHex(),
    });
    const { device, body } = buildPairingRequest(newDevice, sealedDescriptor);
    const createRes = await createPairingRequest(body, "198.51.100.1");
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
      sealedDescriptor: string | null;
      selfSignature: string;
      signingPublicKey: string;
    };
    expect(fetched.deviceId).toBe(device.deviceId);
    // The server relays the sealed descriptor verbatim; it cannot open it.
    expect(fetched.sealedDescriptor).toBe(sealedDescriptor);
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

    const completeRes = await postCompletePairing(
      created.pairingId,
      alice.token,
      completeBody,
    );
    expect(completeRes.status).toBe(200);
    expect(await completeRes.json()).toEqual({
      pairingId: created.pairingId,
      status: "completed",
    });

    // Single-use: second complete and second GET fail.
    const replayCompleteRes = await postCompletePairing(
      created.pairingId,
      alice.token,
      completeBody,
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
      "198.51.100.2",
    );
    expect(badCreateRes.status).toBe(400);
    const { sealedDescriptor: _omitted, ...withoutDescriptor } = badBody;
    expect(
      (await createPairingRequest(withoutDescriptor, "198.51.100.2")).status,
    ).toBe(400);

    // Create a legitimate pending session for negative authorization checks.
    const { device, body } = buildPairingRequest();
    const createRes = await createPairingRequest(body, "198.51.100.2");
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
    const wrongUserRes = await postCompletePairing(pairingId, bob.token, {
      approvalTag: "a".repeat(64),
      headStateHash: "b".repeat(64),
      rootRecoveryPublicKey: bytesToBase64(alice.kem.publicKey),
      rootSigningPublicKey: bytesToBase64(alice.signing.signingPublicKey),
      userId: alice.userId,
    });
    expect(wrongUserRes.status).toBe(403);

    // 5. Completing with mismatched root public keys returns 400.
    const wrongRootRes = await postCompletePairing(pairingId, alice.token, {
      approvalTag: "a".repeat(64),
      headStateHash: "b".repeat(64),
      rootRecoveryPublicKey: bytesToBase64(bob.kem.publicKey),
      rootSigningPublicKey: bytesToBase64(bob.signing.signingPublicKey),
      userId: alice.userId,
    });
    expect(wrongRootRes.status).toBe(400);

    // 6. Completing with an unknown head hash returns 409.
    const unknownHeadRes = await postCompletePairing(pairingId, alice.token, {
      approvalTag: "a".repeat(64),
      headStateHash: "b".repeat(64),
      rootRecoveryPublicKey: bytesToBase64(alice.kem.publicKey),
      rootSigningPublicKey: bytesToBase64(alice.signing.signingPublicKey),
      userId: alice.userId,
    });
    expect(unknownHeadRes.status).toBe(409);

    // 7. Completing with Alice's REAL current head before adding the paired device
    //    reaches the device-membership check and returns 409.
    const chainRes = await fetchUserDeviceChain(alice.userId, alice.token);
    expect(chainRes.status).toBe(200);
    const currentHead = (
      (await chainRes.json()) as { head: { stateHash: string } }
    ).head;
    const realHeadWithoutDeviceRes = await postCompletePairing(
      pairingId,
      alice.token,
      {
        approvalTag: "a".repeat(64),
        headStateHash: currentHead.stateHash,
        rootRecoveryPublicKey: bytesToBase64(alice.kem.publicKey),
        rootSigningPublicKey: bytesToBase64(alice.signing.signingPublicKey),
        userId: alice.userId,
      },
    );
    expect(realHeadWithoutDeviceRes.status).toBe(409);
    expect(await realHeadWithoutDeviceRes.json()).toEqual({
      error: "Committed device state head does not include the paired device",
    });

    // 8. Completing with a stale historical state that once held the device returns 409.
    const addedHead = await commitDeviceChange(carol, {
      add: device,
      signedAt: "2026-12-04T03:02:00.000Z",
    });
    await commitDeviceChange(carol, {
      removeDeviceId: device.deviceId,
      signedAt: "2026-12-04T03:03:00.000Z",
    });
    const staleHistoricalHeadRes = await postCompletePairing(
      pairingId,
      carol.token,
      {
        approvalTag: "a".repeat(64),
        headStateHash: addedHead.stateHash,
        rootRecoveryPublicKey: bytesToBase64(carol.kem.publicKey),
        rootSigningPublicKey: bytesToBase64(carol.signing.signingPublicKey),
        userId: carol.userId,
      },
    );
    expect(staleHistoricalHeadRes.status).toBe(409);
    expect(await staleHistoricalHeadRes.json()).toEqual({
      error: "Committed device state head does not match the current head",
    });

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
  });

  test("rate-limits unauthenticated pairing creation per trusted client IP", async () => {
    const { body } = buildPairingRequest();
    for (
      let attempt = 0;
      attempt < DEVICE_PAIRING_RATE_LIMIT_MAX_REQUESTS;
      attempt += 1
    ) {
      const response = await createPairingRequest(body, "203.0.113.77");
      expect(response.status).toBe(200);
    }
    const throttled = await createPairingRequest(body, "203.0.113.77");
    expect(throttled.status).toBe(429);
  });

  test("concurrent completions allow only one winner via atomic consumption", async () => {
    const { device, body } = buildPairingRequest();
    const createRes = await createPairingRequest(body, "198.51.100.3");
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
