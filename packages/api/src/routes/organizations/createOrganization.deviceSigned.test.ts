import { expect, test } from "bun:test";
import { createMemoryBlobStore, Tearleads } from "@tearleads/client-sdk";
import {
  deviceSignerName,
  generateUserDeviceKeys,
  parseArtifactSigner,
  signPrincipalState,
} from "@tearleads/crypto";
import { createTestExecSql, createTestUser } from "@tearleads/test-utils";
import type { CreateOrganizationRequest } from "@tearleads/validators/request";
import invariant from "invariant";
import { createRegistrationRequestBody } from "../../../test/helpers/api";
import { authenticate } from "../../../test/helpers/authenticate";
import { identityBoundRouteApp as routeApp } from "../../../test/helpers/identityBoundRouteApp";
import { API_TEST_IDENTITY_TRUST_DOMAIN } from "../../../test/helpers/policyProjection";
import { registerUser } from "../../../test/helpers/registerUser";
import { commitDeviceChange } from "../../../test/helpers/userDeviceChain";
import { seedSdkUserDeviceEnrollment } from "../../../test/helpers/userDeviceStateFixtures";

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

  const capturedRequests: CreateOrganizationRequest[] = [];
  const capturedStatuses: number[] = [];
  let interceptNextAsUnavailable = false;
  const server = Bun.serve({
    port: 0,
    async fetch(req) {
      const url = new URL(req.url);
      if (req.method === "POST" && url.pathname === "/organizations") {
        const text = await req.text();
        capturedRequests.push(JSON.parse(text) as CreateOrganizationRequest);
        if (interceptNextAsUnavailable) {
          interceptNextAsUnavailable = false;
          return new Response(JSON.stringify({ error: "intercepted" }), {
            headers: { "content-type": "application/json" },
            status: 503,
          });
        }
        const forwarded = new Request(req.url, {
          method: req.method,
          headers: req.headers,
          body: text,
        });
        const response = await routeApp.fetch(forwarded);
        capturedStatuses.push(response.status);
        return response;
      }
      return routeApp.fetch(req);
    },
  });
  const database = await createTestExecSql("create-org-device-signed-test");
  let sdk: Tearleads | null = null;
  try {
    await seedSdkUserDeviceEnrollment(
      database.execSql,
      alice,
      API_TEST_IDENTITY_TRUST_DOMAIN,
    );
    sdk = new Tearleads({
      apiBaseUrl: server.url.toString().replace(/\/$/, ""),
      identityTrustDomain: API_TEST_IDENTITY_TRUST_DOMAIN,
      blobStoreFactory: () => createMemoryBlobStore(),
      database: {
        client: {
          exec: async ({ sql, bind, rowMode }) => ({
            rows: await database.execSql(
              sql,
              bind,
              rowMode ? { rowMode } : undefined,
            ),
          }),
        },
        execSql: database.execSql,
        id: "create-org-device-signed",
      },
      identityProvisioning: "manual",
      logger: { log: () => {}, logError: () => {} },
    });
    await sdk.identity.setKeyPairs({
      encapsulationKeyPair: alice.kem,
      signingKeyPair: alice.signing,
      signingFingerprint: alice.fingerprint,
    });
    sdk.session.setContext({
      authToken: alice.token,
      isAuthenticated: true,
      userId: alice.userId,
    });

    // 1. Active enrolled device (`alice.device`) creates an organization (200).
    const first = await sdk.session.createOrganization();
    expect(first).not.toBeNull();
    const firstRequest = capturedRequests[0];
    invariant(firstRequest, "expected captured POST /organizations request");
    expect(capturedStatuses[0]).toBe(200);
    expect(
      parseArtifactSigner(
        firstRequest.initialOrganizationPolicy.state.signerDeviceId,
      ).kind,
    ).toBe("device");

    // Capture a second, uncommitted device-signed POST /organizations payload
    // before removing `alice.device`.
    interceptNextAsUnavailable = true;
    await sdk.session.createOrganization();
    const uncommittedRequest = capturedRequests[1];
    invariant(uncommittedRequest, "expected captured uncommitted request");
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
  } finally {
    await sdk?.dispose();
    await server.stop(true);
    database.close();
  }
});
