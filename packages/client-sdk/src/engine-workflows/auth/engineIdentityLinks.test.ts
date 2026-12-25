import { afterEach, expect, spyOn, test } from "bun:test";
import {
  decodeIdentityLink,
  encodeIdentityLinkToken,
  IDENTITY_LINK_PATH,
} from "@tearleads/crypto";
import { bytesToBase64 } from "@tearleads/encoding";
import {
  createEnrollmentTestEngine,
  createRootShell,
} from "../../../test/helpers/client/enrollmentTestEngine";
import type { EngineClient } from "../../engine";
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
