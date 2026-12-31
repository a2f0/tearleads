import { expect, test } from "bun:test";
import {
  deviceSignerName,
  generateUserDeviceKeys,
  parseArtifactSigner,
  signPrincipalState,
} from "@tearleads/crypto";
import { createTestUser } from "@tearleads/test-utils";
import {
  createOrganizationRequestBody,
  createRegistrationRequestBody,
} from "../../../../test/helpers/api";
import { identityBoundRouteApp as routeApp } from "../../../../test/helpers/auth/identityBoundRouteApp";
import { commitDeviceChange } from "../../../../test/helpers/auth/userDeviceChain";
import { authenticate } from "../../../../test/helpers/authenticate";
import { registerUser } from "../../../../test/helpers/registerUser";

function postOrganizations(token: string, body: unknown): Request {
  return new Request("http://localhost/organizations", {
    method: "POST",
    headers: {
      authorization: `Bearer ${token}`,
      "content-type": "application/json",
    },
    body: JSON.stringify(body),
  });
}

test("POST /auth/register rejects a legitimately signed genesis organization policy naming a device signer", async () => {
  const alice = createTestUser();
  const payload = await createRegistrationRequestBody(
    alice.signing.signingPublicKey,
    alice.signing.signingPrivateKey,
    alice.kem.publicKey,
    { device: alice.device, userId: crypto.randomUUID() },
  );
  const { signature: _oldSig, ...unsignedOrgState } =
    payload.initialOrganizationPolicy.state;
  const resignedOrgState = await signPrincipalState(
    {
      ...unsignedOrgState,
      signerDeviceId: deviceSignerName({
        deviceId: alice.device.deviceId,
        stateHash: "a".repeat(64),
      }),
    },
    alice.signing.signingPrivateKey,
  );
  const tampered = {
    ...payload,
    initialOrganizationPolicy: {
      ...payload.initialOrganizationPolicy,
      state: resignedOrgState,
    },
  };

  const res = await routeApp.fetch(
    new Request("http://localhost/auth/register", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(tampered),
    }),
  );
  expect(res.status).toBe(400);
  const body = (await res.json()) as { error?: string };
  expect(body.error).toContain("root signer cannot claim a device signer name");
});

test("POST /organizations accepts active device, replays pre-removal commit as 200, and rejects removed device on fresh create with 403", async () => {
  const alice = createTestUser();
  await registerUser(alice);
  await authenticate(alice);

  const secondary = generateUserDeviceKeys();
  await commitDeviceChange(alice, {
    add: secondary,
    signedAt: "2026-10-20T00:00:00.000Z",
  });

  const artifactSigner = {
    signerDeviceId: deviceSignerName({
      deviceId: alice.device.deviceId,
      stateHash: alice.userDeviceStateHash,
    }),
    signingPrivateKey: alice.device.signingKeyPair.signingPrivateKey,
    signingPublicKey: alice.device.signingKeyPair.signingPublicKey,
  };

  // 1. Active enrolled device (`alice.device`) creates an organization (200).
  const firstRequest = await createOrganizationRequestBody(alice, {
    artifactSigner,
  });
  expect(
    parseArtifactSigner(
      firstRequest.initialOrganizationPolicy.state.signerDeviceId,
    ).kind,
  ).toBe("device");
  const firstRes = await routeApp.fetch(
    postOrganizations(alice.token, firstRequest),
  );
  expect(firstRes.status, await firstRes.clone().text()).toBe(200);

  // Build a second, uncommitted device-signed POST /organizations payload
  // before removing `alice.device`.
  const uncommittedRequest = await createOrganizationRequestBody(alice, {
    artifactSigner,
  });
  expect(uncommittedRequest.organizationId).not.toBe(
    firstRequest.organizationId,
  );

  // Remove `alice.device` from Alice's device chain (secondary stays active).
  await commitDeviceChange(alice, {
    removeDeviceId: alice.device.deviceId,
    signedAt: "2026-10-20T01:00:00.000Z",
  });

  // 2. Lost-response replay of the pre-removal organization creation still
  // returns 200 idempotently after the signing device was removed.
  const replayRes = await routeApp.fetch(
    postOrganizations(alice.token, firstRequest),
  );
  expect(replayRes.status).toBe(200);
  const replayBody = (await replayRes.json()) as { organizationId: string };
  expect(replayBody.organizationId).toBe(firstRequest.organizationId);

  // 3. A fresh (uncommitted) POST /organizations signed by the removed device
  // is rejected with 403.
  const freshRes = await routeApp.fetch(
    postOrganizations(alice.token, uncommittedRequest),
  );
  expect(freshRes.status).toBe(403);
});
