import { afterEach, expect, spyOn, test } from "bun:test";
import { openNativeMemoryEngine } from "@tearleads/core/native";
import {
  decodeIdentityLink,
  encodeIdentityLinkToken,
  generateKemSeedAndKeyPair,
  generateSigningKeyPair,
  IDENTITY_LINK_PATH,
  toFingerprint,
} from "@tearleads/crypto";
import { bytesToBase64 } from "@tearleads/encoding";
import {
  createEnrollmentTestEngine,
  createRootShell,
} from "../../../test/helpers/client/enrollmentTestEngine";
import { quietLogger } from "../../../test/helpers/data/clientTestSupport";
import { createEngineRuntimeShell } from "../../client/runtime/engineRuntimeShell";
import { createMemoryBlobStore } from "../../data/blobs/memoryBlobStore";
import {
  createDirectEngineTransport,
  createEngineClient,
  type EngineClient,
} from "../../engine";
import * as remoteWorkflow from "../engineRemoteWorkflow";
import {
  createEngineIdentityLinkForUser,
  resolveEngineVerifiedIdentity,
  verifyEngineIdentityLink,
} from "./engineIdentityLinks";

const API_BASE_URL = "https://api.example.test/api";
const APP_URL = "https://app.example.test";
// No key hashes to these, so whoever names them has them from the engine.
const OWN_FINGERPRINT = "a".repeat(64);
const BOBS_FINGERPRINT = "b".repeat(64);
const ALICE_ID = "11111111-1111-4111-8111-111111111111";
const BOB_ID = "22222222-2222-4222-8222-222222222222";
const BOB = {
  bundleFingerprint: BOBS_FINGERPRINT,
  encapsulationKeyFingerprint: "bob-encapsulation-fingerprint",
  encapsulationPublicKey: "bob-encapsulation-key",
  found: true,
  signingKeyFingerprint: "bob-signing-fingerprint",
  signingPublicKey: "bob-signing-key",
};

const LINK_TO_BOB = `${APP_URL}${IDENTITY_LINK_PATH}${encodeIdentityLinkToken({
  fingerprint: BOBS_FINGERPRINT,
  identityTrustDomain: API_BASE_URL,
  userId: BOB_ID,
})}`;

const cleanups: Array<() => void> = [];

afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
});

/** A signed-out shell whose engine answers the import of Bob with `bob`. */
async function openShell(bob: Error | Readonly<Record<string, unknown>> = BOB) {
  const engine = createEnrollmentTestEngine([]);
  const sdk = await createRootShell({ engine: engine.client });
  const imports: unknown[] = [];
  const bindings: unknown[] = [];
  const failures: Error[] = [];
  const workflow = spyOn(
    remoteWorkflow,
    "runEngineRemoteOrgWorkflow",
  ).mockImplementation(async (_client, input) => {
    imports.push(input);
    if (bob instanceof Error) throw bob;
    return bob;
  });
  const dispatch = spyOn(engine.client, "dispatch").mockImplementation((async (
    command: Parameters<EngineClient["dispatch"]>[0],
  ) => {
    if (command.method !== "setIdentityAccountBinding") {
      throw new Error(`unexpected ${command.method}`);
    }
    const failure = failures.pop();
    if (failure) throw failure;
    bindings.push(command.input);
    return {
      binding: { bundleFingerprint: OWN_FINGERPRINT },
      kind: "identityAccountBinding",
    };
  }) as EngineClient["dispatch"]);
  cleanups.push(() => {
    workflow.mockRestore();
    dispatch.mockRestore();
    sdk.dispose();
  });
  sdk.session.setContext({ userId: ALICE_ID });
  const shared = { apiBaseUrl: API_BASE_URL, client: engine.client, sdk };
  return {
    bindings,
    failures,
    imports,
    linkFor: (userId: string) =>
      createEngineIdentityLinkForUser({ ...shared, appUrl: APP_URL, userId }),
    sdk,
    shared,
  };
}

test("the engine names the fingerprint in the user's own link, without a session", async () => {
  const { bindings, imports, linkFor, sdk } = await openShell();
  expect(sdk.session.isAuthenticated).toBe(false);

  const [link, sameLink] = await Promise.all([
    linkFor(ALICE_ID),
    linkFor(ALICE_ID),
  ]);
  expect(sameLink).toBe(link);
  expect(decodeIdentityLink(link ?? "")).toEqual({
    fingerprint: OWN_FINGERPRINT,
    identityTrustDomain: API_BASE_URL,
    userId: ALICE_ID,
  });
  expect(await linkFor(ALICE_ID)).toBe(link);

  const keys = sdk.identity;
  expect(bindings).toEqual([
    {
      encapsulationPublicKeyBase64: bytesToBase64(
        keys.encapsulationKeyPair?.publicKey ?? new Uint8Array(),
      ),
      // The engine files pins under the origin.
      identityTrustDomain: "https://api.example.test",
      provenance: "self",
      signingPublicKeyBase64: bytesToBase64(
        keys.signingKeyPair?.signingPublicKey ?? new Uint8Array(),
      ),
      userId: ALICE_ID,
    },
  ]);
  expect(imports).toEqual([]);
});

test("the engine names the fingerprint in a link to somebody else", async () => {
  const { bindings, imports, linkFor, shared } = await openShell();
  expect(decodeIdentityLink((await linkFor(BOB_ID)) ?? "")?.fingerprint).toBe(
    BOBS_FINGERPRINT,
  );
  expect(imports).toEqual([
    {
      operation: "importVerifiedUser",
      pinOnly: true,
      provenance: "link",
      userId: BOB_ID,
    },
  ]);
  const bob = await resolveEngineVerifiedIdentity({
    ...shared,
    userId: BOB_ID,
  });
  expect(bob?.signingPublicKey).toBe(BOB.signingPublicKey);
  expect(imports).toHaveLength(1);
  expect(bindings).toEqual([]);
});

test("a checked link gives the fingerprint for the next one", async () => {
  const { imports, linkFor, shared } = await openShell();
  const bob = await verifyEngineIdentityLink({ ...shared, link: LINK_TO_BOB });
  expect(bob.userId).toBe(BOB_ID);
  expect(imports).toEqual([
    {
      expectedBundleFingerprint: BOBS_FINGERPRINT,
      operation: "importVerifiedUser",
      provenance: "link",
      useCachedPin: true,
      userId: BOB_ID,
    },
  ]);
  expect(decodeIdentityLink((await linkFor(BOB_ID)) ?? "")?.fingerprint).toBe(
    BOBS_FINGERPRINT,
  );
  expect(imports).toHaveLength(1);
});

test("an identity without a fingerprint is no answer", async () => {
  const { bundleFingerprint: _, ...incomplete } = BOB;
  const { linkFor, shared } = await openShell(incomplete);
  await expect(
    verifyEngineIdentityLink({ ...shared, link: LINK_TO_BOB }),
  ).rejects.toThrow("incomplete");
  expect(await linkFor(BOB_ID)).toBeNull();
});

test("an engine that fails once is asked again for the user's own link", async () => {
  const { failures, linkFor } = await openShell();
  failures.push(new Error("the database is closed"));
  await expect(linkFor(ALICE_ID)).rejects.toThrow("the database is closed");
  expect(await linkFor(ALICE_ID)).toStartWith(APP_URL);
});

test("a link to other keys says what to do, and its user stays unknown", async () => {
  const { linkFor, shared } = await openShell(
    new Error(
      "fetched user identity bundle fingerprint does not match expected fingerprint",
    ),
  );
  await expect(
    verifyEngineIdentityLink({ ...shared, link: LINK_TO_BOB }),
  ).rejects.toThrow("The identity keys do not match this link.");
  expect(await linkFor(BOB_ID)).toBeNull();
});

test("a user id that no server has confirmed gets no link and no pin", async () => {
  const { bindings, imports, linkFor, sdk } = await openShell();
  sdk.session.setUserId(BOB_ID);
  expect(sdk.session.userIdAcknowledged).toBe(false);
  expect(await linkFor(BOB_ID)).toBeNull();
  expect(bindings).toEqual([]);
  expect(imports).toEqual([]);
});

test("userIdentities.createLink matches the real engine when apiBaseUrl carries a path", async () => {
  const nativeEngine = openNativeMemoryEngine();
  nativeEngine.migrateSchema();
  const client = createEngineClient(
    createDirectEngineTransport(nativeEngine, { closeHostOnClose: true }),
  );
  const signingKeyPair = generateSigningKeyPair(new Uint8Array(32).fill(11));
  const sdk = createEngineRuntimeShell({
    apiBaseUrl: API_BASE_URL,
    blobStoreFactory: () => createMemoryBlobStore(),
    identity: {
      encapsulationKeyPair: generateKemSeedAndKeyPair(),
      signingFingerprint: await toFingerprint(signingKeyPair.signingPublicKey),
      signingKeyPair,
    },
    logger: quietLogger,
    online: true,
  });
  cleanups.push(() => {
    sdk.dispose();
    void client.close();
  });

  sdk.session.setContext({ userId: ALICE_ID });
  const sdkLink = await sdk.userIdentities.createLink(APP_URL);
  const sdkLinkFor = await sdk.userIdentities.createLinkFor(ALICE_ID, APP_URL);
  const engineLink = await createEngineIdentityLinkForUser({
    apiBaseUrl: API_BASE_URL,
    appUrl: APP_URL,
    client,
    sdk,
    userId: ALICE_ID,
  });

  expect(engineLink).toBeTruthy();
  expect(sdkLink).toBe(engineLink as string);
  expect(sdkLinkFor).toBe(engineLink);

  // Confirm the real engine's importVerifiedUser (pinOnly) computes and accepts
  // the exact same fingerprint against its api_origin.
  const nowMs = Date.now();
  await client.dispatch({
    config: {
      apiOrigin: "https://api.example.test",
      deviceId: "dev-link",
      userId: ALICE_ID,
    },
    initialCrawl: false,
    method: "syncStart",
    session: {
      issuedAtMs: nowMs,
      loginWsTicket: { issuedAtMs: nowMs, ticket: "ws-link" },
      token: "tok",
      userId: ALICE_ID,
    },
  });
  const parsed = decodeIdentityLink(sdkLink);
  expect(parsed).toMatchObject({
    identityTrustDomain: API_BASE_URL,
    userId: ALICE_ID,
  });
  if (!parsed) throw new Error("Expected decoded identity link.");
  const pinResult = await client.dispatch({
    input: {
      expectedBundleFingerprint: parsed.fingerprint,
      operation: "importVerifiedUser",
      pinOnly: true,
      provenance: "self",
      userId: ALICE_ID,
    },
    method: "remoteOrgWorkflow",
  });
  expect(pinResult.kind).toBe("syncStatus");
  if (pinResult.kind === "syncStatus") {
    const workflow = pinResult.status.lastWorkflowResult;
    expect(workflow?.ok).toBe(true);
    if (workflow?.ok) {
      expect(workflow.data).toMatchObject({
        bundleFingerprint: parsed.fingerprint,
        found: true,
        userId: ALICE_ID,
      });
    }
  }
});

test("engine identity links resolve relative apiBaseUrl against ambient location", async () => {
  const hadLocation = "location" in globalThis;
  const originalLocation = globalThis.location;
  Reflect.set(globalThis, "location", {
    href: "https://app.example.test/app/settings",
  });
  cleanups.push(() => {
    if (hadLocation) {
      Reflect.set(globalThis, "location", originalLocation);
    } else {
      Reflect.deleteProperty(globalThis, "location");
    }
  });

  const { bindings, shared } = await openShell();
  const link = await createEngineIdentityLinkForUser({
    ...shared,
    apiBaseUrl: "/api",
    appUrl: APP_URL,
    userId: ALICE_ID,
  });
  expect(decodeIdentityLink(link ?? "")).toEqual({
    fingerprint: OWN_FINGERPRINT,
    identityTrustDomain: "https://app.example.test/api",
    userId: ALICE_ID,
  });
  expect(bindings).toHaveLength(1);
  expect(bindings[0]).toMatchObject({
    identityTrustDomain: "https://app.example.test",
    userId: ALICE_ID,
  });

  const relativeBobLink = `${APP_URL}${IDENTITY_LINK_PATH}${encodeIdentityLinkToken(
    {
      fingerprint: BOBS_FINGERPRINT,
      identityTrustDomain: "https://app.example.test/api",
      userId: BOB_ID,
    },
  )}`;
  const verified = await verifyEngineIdentityLink({
    ...shared,
    apiBaseUrl: "/api",
    link: relativeBobLink,
  });
  expect(verified.userId).toBe(BOB_ID);
});
