import { afterEach, expect, test } from "bun:test";
import {
  createEngineRuntimeShell,
  createMemoryBlobStore,
  LEGAL_TERMS_VERSION,
} from "@tearleads/client-sdk";
import { registerViaEngine } from "@tearleads/client-sdk/engine-workflows";
import {
  authChallengeSigningBytes,
  type EncapsulationKeyPair,
  generateKemSeedAndKeyPair,
  generateSigningSeedAndKeyPair,
  type SigningKeyPair,
  sign,
  toFingerprint,
} from "@tearleads/crypto";
import { bytesToBase64 } from "@tearleads/encoding";
import invariant from "invariant";
import { openWasmEngineClientForTest } from "../../test/helpers/engineIntegrationHarness";
import {
  getProxiedApiNetworkActivitySnapshot,
  MOCK_SERVER_RESET_TIMEOUT_MS,
  resetMockServer,
  useTestApiAppHandlers,
} from "../../test/helpers/msw/server";

const apiBaseUrl = "http://localhost:3001";

afterEach(async () => {
  await resetMockServer();
}, MOCK_SERVER_RESET_TIMEOUT_MS);

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitForActiveProxiedApiRequest(): Promise<void> {
  const deadline = Date.now() + 100;

  while (Date.now() <= deadline) {
    if (getProxiedApiNetworkActivitySnapshot().activeRequestCount > 0) {
      return;
    }

    await delay(1);
  }

  throw new Error("Expected an active proxied API request.");
}

async function registerIdentity(
  signingKeyPair: SigningKeyPair,
  encapsulationKeyPair: EncapsulationKeyPair,
): Promise<{ userId: string }> {
  const client = await openWasmEngineClientForTest({
    syncNetwork: { fetchImpl: globalThis.fetch },
  });
  const tearleads = createEngineRuntimeShell({
    apiBaseUrl,
    blobStore: createMemoryBlobStore(),
    identityProvisioning: "manual",
  });
  try {
    await tearleads.identity.setKeyPairs({
      encapsulationKeyPair,
      signingKeyPair,
    });
    const outcome = await registerViaEngine(client, tearleads, apiBaseUrl, {
      acceptedLegalTermsVersion: LEGAL_TERMS_VERSION,
      deviceDescriptor: { os: "test", platform: "desktop" },
    });
    invariant(
      outcome !== null && "challenge" in outcome,
      "Expected registration challenge.",
    );
    const userId = tearleads.session.userId;
    invariant(userId, "Expected registered userId.");
    return { userId };
  } finally {
    await client.close();
    tearleads.dispose();
  }
}

async function requestChallenge(fingerprint: string): Promise<Response> {
  return fetch(`${apiBaseUrl}/auth/challenge`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ fingerprint }),
  });
}

async function verifySession(
  fingerprint: string,
  signature: Uint8Array,
): Promise<Response> {
  return fetch(`${apiBaseUrl}/auth/verify`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      fingerprint,
      signature: bytesToBase64(signature),
    }),
  });
}

async function requestUserIdentity(
  token: string,
  userId: string,
): Promise<Response> {
  return fetch(`${apiBaseUrl}/auth/user-identity/${userId}`, {
    headers: {
      Authorization: `Bearer ${token}`,
    },
  });
}

test("resetMockServer recreates isolated auth state for the proxied test API app", async () => {
  useTestApiAppHandlers();

  const signingKeys = generateSigningSeedAndKeyPair();
  const kemKeys = generateKemSeedAndKeyPair();
  const fingerprint = await toFingerprint(signingKeys.signingPublicKey);
  const { userId } = await registerIdentity(signingKeys, kemKeys);

  const challengeResponse = await requestChallenge(fingerprint);
  expect(challengeResponse.status).toBe(200);
  const challengeBody = await challengeResponse.json();
  invariant(
    typeof challengeBody.challenge === "string",
    "Expected challenge string.",
  );

  const tokenResponse = await verifySession(
    fingerprint,
    sign(
      authChallengeSigningBytes({
        apiOrigin: apiBaseUrl,
        challengeHex: challengeBody.challenge,
        fingerprint,
      }),
      signingKeys.signingPrivateKey,
    ),
  );
  expect(tokenResponse.status).toBe(200);
  const tokenBody = await tokenResponse.json();
  invariant(typeof tokenBody.token === "string", "Expected session token.");

  const authenticatedResponse = await requestUserIdentity(
    tokenBody.token,
    userId,
  );
  expect(authenticatedResponse.status).toBe(200);

  await resetMockServer();
  useTestApiAppHandlers();

  const staleSessionResponse = await requestUserIdentity(
    tokenBody.token,
    userId,
  );
  expect(staleSessionResponse.status).toBe(401);

  const resetChallengeResponse = await requestChallenge(fingerprint);
  expect(resetChallengeResponse.status).toBe(404);
}, 30_000);

test("resetMockServer leaves active proxied API accounting intact when idle times out", async () => {
  useTestApiAppHandlers({ responseDelayMs: 100 });

  const pendingResponse = fetch(`${apiBaseUrl}/`);
  await waitForActiveProxiedApiRequest();

  await expect(
    resetMockServer({ proxiedApiQuietMs: 1, proxiedApiTimeoutMs: 10 }),
  ).rejects.toThrow("Timed out waiting for proxied API network idle");

  expect(getProxiedApiNetworkActivitySnapshot()).toEqual({
    activeRequestCount: 1,
    completedRequestCount: 0,
  });

  const response = await pendingResponse;
  expect(response.status).toBe(200);
  expect(getProxiedApiNetworkActivitySnapshot()).toEqual({
    activeRequestCount: 0,
    completedRequestCount: 1,
  });

  await resetMockServer();
});
