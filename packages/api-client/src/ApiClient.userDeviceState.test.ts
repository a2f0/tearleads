import { expect } from "bun:test";
import {
  authorUserDeviceState,
  createUserKeyEpochSecret,
  generateKemSeedAndKeyPair,
  generateSigningSeedAndKeyPair,
  generateUserDeviceKeys,
  signDevicePairingRequest,
} from "@tearleads/crypto";
import { bytesToBase64 } from "@tearleads/encoding";
import { HttpResponse, http } from "msw";
import {
  apiBaseUrl,
  server,
  testApiClient,
} from "../test/helpers/apiClientTestHarness";
import { ApiClient } from "./ApiClient";

const userId = "22222222-2222-4222-8222-222222222222";
const head = { stateHash: "a".repeat(64), userId, version: 3 };

testApiClient("a chain page is read after the version held", async () => {
  const queries: (string | null)[] = [];
  server.use(
    http.get(`${apiBaseUrl}/auth/device-states/${userId}`, ({ request }) => {
      queries.push(new URL(request.url).searchParams.get("afterVersion"));
      return HttpResponse.json({ head, links: [] });
    }),
  );
  const client = new ApiClient(apiBaseUrl);

  expect(await client.getUserDeviceChainResult(userId)).toMatchObject({
    data: { head, links: [] },
    ok: true,
  });
  await client.getUserDeviceChainResult(userId, 2);
  expect(queries).toEqual(["0", "2"]);
});

testApiClient("a user with no chain has no keys", async () => {
  server.use(
    http.get(`${apiBaseUrl}/auth/device-state/keys`, () =>
      HttpResponse.json({ error: "User has no device chain" }, { status: 404 }),
    ),
  );
  const result = await new ApiClient(apiBaseUrl).getUserDeviceKeysResult();
  expect(result).toMatchObject({ ok: false, status: 404 });
});

testApiClient("the head's keys are read for the signed-in user", async () => {
  const keys = { head, keyEnvelopes: [], sealedUserKeyring: null };
  server.use(
    http.get(`${apiBaseUrl}/auth/device-state/keys`, () =>
      HttpResponse.json(keys),
    ),
  );
  expect(
    await new ApiClient(apiBaseUrl).getUserDeviceKeysResult(),
  ).toMatchObject({ data: keys, ok: true });
});

testApiClient("a commit reports its head or a conflict", async () => {
  const bodies: unknown[] = [];
  let status = 200;
  server.use(
    http.put(`${apiBaseUrl}/auth/device-state`, async ({ request }) => {
      bodies.push(await request.json());
      return status === 200
        ? HttpResponse.json({ head })
        : HttpResponse.json(
            { code: "user_device_state_conflict", error: "Stale" },
            { status },
          );
    }),
  );
  const client = new ApiClient(apiBaseUrl);
  const signing = generateSigningSeedAndKeyPair();
  const device = generateUserDeviceKeys();
  const { bundle } = await authorUserDeviceState({
    identity: {
      userId,
      rootSigningPublicKey: signing.signingPublicKey,
      rootRecoveryPublicKey: generateKemSeedAndKeyPair().publicKey,
    },
    progress: null,
    addDevices: [
      {
        deviceId: device.deviceId,
        signingPublicKey: device.signingKeyPair.signingPublicKey,
        encapsulationPublicKey: device.encapsulationKeyPair.publicKey,
        descriptor: null,
        label: null,
      },
    ],
    removeDeviceIds: [],
    keyEpochSecrets: [createUserKeyEpochSecret()],
    signer: { kind: "root", signingPrivateKey: signing.signingPrivateKey },
    signedAt: new Date().toISOString(),
  });

  expect(await client.commitUserDeviceStateResult(bundle)).toMatchObject({
    data: { head },
    ok: true,
  });
  status = 409;
  expect(await client.commitUserDeviceStateResult(bundle)).toMatchObject({
    ok: false,
    status: 409,
  });
  expect(bodies).toEqual([bundle, bundle]);
  // A body that is not a bundle is refused before any request is sent.
  await expect(
    client.commitUserDeviceStateResult({} as never),
  ).rejects.toBeInstanceOf(TypeError);
  expect(bodies).toHaveLength(2);
});

testApiClient(
  "device pairing rendezvous methods send expected paths, headers, and bodies",
  async () => {
    const seen: { method: string; path: string; header: string | null }[] = [];
    const pairingId = "0123456789abcdef0123456789abcdef";
    const statusToken = "a".repeat(64);
    const device = generateUserDeviceKeys();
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
    const rootSigningPublicKey = bytesToBase64(
      generateSigningSeedAndKeyPair().signingPublicKey,
    );
    const rootRecoveryPublicKey = bytesToBase64(
      generateKemSeedAndKeyPair().publicKey,
    );
    const expiresAt = "2026-12-04T04:00:00.000Z";
    const headStateHash = "b".repeat(64);
    const approvalTag = "c".repeat(64);

    const record = (request: Request) => {
      seen.push({
        header: request.headers.get("x-pairing-status-token"),
        method: request.method,
        path: new URL(request.url).pathname,
      });
    };

    server.use(
      http.post(`${apiBaseUrl}/auth/device-pairing`, ({ request }) => {
        record(request);
        return HttpResponse.json({ expiresAt, pairingId, statusToken });
      }),
      http.get(
        `${apiBaseUrl}/auth/device-pairing/${pairingId}`,
        ({ request }) => {
          record(request);
          return HttpResponse.json({
            deviceId: device.deviceId,
            encapsulationPublicKey,
            expiresAt,
            pairingId,
            sealedDescriptor: null,
            selfSignature,
            signingPublicKey,
          });
        },
      ),
      http.post(
        `${apiBaseUrl}/auth/device-pairing/${pairingId}/complete`,
        ({ request }) => {
          record(request);
          return HttpResponse.json({ pairingId, status: "completed" });
        },
      ),
      http.get(
        `${apiBaseUrl}/auth/device-pairing/${pairingId}/status`,
        ({ request }) => {
          record(request);
          return HttpResponse.json({
            approvalTag,
            expiresAt,
            headStateHash,
            pairingId,
            rootRecoveryPublicKey,
            rootSigningPublicKey,
            status: "completed",
            userId,
          });
        },
      ),
      http.delete(
        `${apiBaseUrl}/auth/device-pairing/${pairingId}`,
        ({ request }) => {
          record(request);
          return HttpResponse.json({ cancelled: true });
        },
      ),
    );

    const client = new ApiClient(apiBaseUrl);
    client.setAuthToken("token-1");

    expect(
      await client.createDevicePairingResult({
        deviceId: device.deviceId,
        encapsulationPublicKey,
        sealedDescriptor: null,
        selfSignature,
        signingPublicKey,
      }),
    ).toMatchObject({ data: { pairingId, statusToken }, ok: true });

    expect(await client.getDevicePairingResult(pairingId)).toMatchObject({
      data: { deviceId: device.deviceId, pairingId },
      ok: true,
    });

    expect(
      await client.completeDevicePairingResult(pairingId, {
        approvalTag,
        headStateHash,
        rootRecoveryPublicKey,
        rootSigningPublicKey,
        userId,
      }),
    ).toMatchObject({ data: { pairingId, status: "completed" }, ok: true });

    expect(
      await client.getDevicePairingStatusResult(pairingId, statusToken),
    ).toMatchObject({ data: { status: "completed", userId }, ok: true });

    expect(
      await client.cancelDevicePairingResult(pairingId, statusToken),
    ).toMatchObject({ data: { cancelled: true }, ok: true });

    expect(seen).toEqual([
      { header: null, method: "POST", path: "/auth/device-pairing" },
      {
        header: null,
        method: "GET",
        path: `/auth/device-pairing/${pairingId}`,
      },
      {
        header: null,
        method: "POST",
        path: `/auth/device-pairing/${pairingId}/complete`,
      },
      {
        header: statusToken,
        method: "GET",
        path: `/auth/device-pairing/${pairingId}/status`,
      },
      {
        header: statusToken,
        method: "DELETE",
        path: `/auth/device-pairing/${pairingId}`,
      },
    ]);
  },
);
