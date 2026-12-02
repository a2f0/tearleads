import { expect } from "bun:test";
import {
  authorUserDeviceState,
  createUserKeyEpochSecret,
  generateKemSeedAndKeyPair,
  generateSigningSeedAndKeyPair,
  generateUserDeviceKeys,
} from "@tearleads/crypto";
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
