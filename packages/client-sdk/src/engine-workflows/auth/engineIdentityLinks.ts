import {
  decodeIdentityLink,
  encodeIdentityLinkToken,
  IDENTITY_LINK_PATH,
  toFingerprint,
} from "@tearleads/crypto";
import { bytesToBase64 } from "@tearleads/encoding";
import type { ResolvedUserIdentity } from "../../client";
import { resolveIdentityTrustDomain } from "../../data/trustedUserIdentity/trustDomain";
import type { EngineClient } from "../../engine";
import type { Tearleads } from "../../Tearleads";
import { resolveCanonicalApiOrigin } from "../engineLiveSyncCredentials";
import {
  readNonEmptyString,
  readRecordField,
  runEngineRemoteOrgWorkflow,
} from "../engineRemoteWorkflow";
import { ensureAuthenticatedEngineSyncSession } from "./engineAuthSessionHelpers";

function requireIdentityTrustDomain(apiBaseUrl: string): string {
  const trimmed = apiBaseUrl.trim();
  const domain =
    trimmed.length > 0
      ? resolveIdentityTrustDomain({ apiBaseUrl: trimmed })
      : null;
  if (!domain) {
    throw new Error("API base URL is invalid");
  }
  return domain;
}

/** An identity that the engine has checked, with what a link to its user names. */
interface VerifiedUserIdentity extends ResolvedUserIdentity {
  readonly bundleFingerprint: string;
}

const verifiedIdentityLinksByClient = new WeakMap<
  EngineClient,
  Map<string, VerifiedUserIdentity>
>();

function getVerifiedIdentityCache(
  client: EngineClient,
): Map<string, VerifiedUserIdentity> {
  let cache = verifiedIdentityLinksByClient.get(client);
  if (!cache) {
    cache = new Map();
    verifiedIdentityLinksByClient.set(client, cache);
  }
  return cache;
}

function readVerifiedIdentity(
  answer: Readonly<Record<string, unknown>>,
  userId: string,
): VerifiedUserIdentity | null {
  const read = (field: string) =>
    readNonEmptyString(readRecordField(answer, field));
  const bundleFingerprint = read("bundleFingerprint");
  const encapsulationKeyFingerprint = read("encapsulationKeyFingerprint");
  const encapsulationPublicKey = read("encapsulationPublicKey");
  const signingKeyFingerprint = read("signingKeyFingerprint");
  const signingPublicKey = read("signingPublicKey");
  return bundleFingerprint &&
    encapsulationKeyFingerprint &&
    encapsulationPublicKey &&
    signingKeyFingerprint &&
    signingPublicKey
    ? {
        bundleFingerprint,
        encapsulationKeyFingerprint,
        encapsulationPublicKey,
        signingKeyFingerprint,
        signingPublicKey,
        userId,
      }
    : null;
}

const IDENTITY_KEYS_MISMATCH_MESSAGE =
  "The identity keys do not match this link. Ask the person to confirm their identity link through your trusted channel.";

export async function verifyEngineIdentityLink(input: {
  readonly apiBaseUrl: string;
  readonly client: EngineClient;
  readonly link: string;
  readonly sdk: Tearleads;
}): Promise<ResolvedUserIdentity> {
  const expectation = decodeIdentityLink(input.link);
  if (!expectation) {
    throw new Error("Identity link is invalid");
  }
  const expectedDomain = requireIdentityTrustDomain(input.apiBaseUrl);
  if (expectation.identityTrustDomain !== expectedDomain) {
    throw new Error("Identity link belongs to a different server");
  }
  const cache = getVerifiedIdentityCache(input.client);
  await ensureAuthenticatedEngineSyncSession(
    input.client,
    input.apiBaseUrl,
    input.sdk,
  );
  // Rust validates `expectedBundleFingerprint` BEFORE persisting the pin into
  // `trusted_user_identity_pins`, so a dishonest server cannot poison local pins.
  let imported: Readonly<Record<string, unknown>>;
  try {
    imported = await runEngineRemoteOrgWorkflow(input.client, {
      expectedBundleFingerprint: expectation.fingerprint,
      operation: "importVerifiedUser",
      provenance: "link",
      useCachedPin: true,
      userId: expectation.userId,
    });
  } catch (error: unknown) {
    if (
      error instanceof Error &&
      error.message.includes("does not match expected fingerprint")
    ) {
      throw new Error(IDENTITY_KEYS_MISMATCH_MESSAGE);
    }
    throw error;
  }
  const resolved = readVerifiedIdentity(imported, expectation.userId);
  if (!resolved) {
    throw new Error("Verified user identity response was incomplete");
  }
  cache.set(expectation.userId, resolved);
  return resolved;
}

interface OwnIdentityKeys {
  readonly encapsulationPublicKey: Uint8Array;
  readonly signingPublicKey: Uint8Array;
}

/** The signed-in user's root public keys, if `userId` is that user. */
function ownIdentityKeys(
  sdk: Tearleads,
  userId: string,
): OwnIdentityKeys | null {
  const { auth, crypto } = sdk.runtime.input();
  if ((auth.userId ?? sdk.session.userId) !== userId) return null;
  const { encapsulationKeyPair, rootIdentity, signingKeyPair } = sdk.identity;
  const signingPublicKey =
    crypto.signingKeyPair?.signingPublicKey ??
    signingKeyPair?.signingPublicKey ??
    rootIdentity?.signingPublicKey;
  const encapsulationPublicKey =
    crypto.encapsulationKeyPair?.publicKey ??
    encapsulationKeyPair?.publicKey ??
    rootIdentity?.encapsulationPublicKey;
  return signingPublicKey && encapsulationPublicKey
    ? { encapsulationPublicKey, signingPublicKey }
    : null;
}

const ownLinksByClient = new WeakMap<
  EngineClient,
  { readonly fingerprint: Promise<string>; readonly identity: string }
>();

/**
 * What a link to the signed-in user names. The engine answers it when it pins the
 * user's own keys, which needs no session and works before the sign-in has pinned them.
 */
function readOwnBundleFingerprint(input: {
  readonly apiBaseUrl: string;
  readonly client: EngineClient;
  readonly keys: OwnIdentityKeys;
  readonly userId: string;
}): Promise<string> {
  // The engine files every pin under the origin, also where the link has a path.
  const identityTrustDomain = resolveCanonicalApiOrigin(input.apiBaseUrl);
  if (!identityTrustDomain) {
    return Promise.reject(new Error("API base URL is invalid"));
  }
  const binding = {
    encapsulationPublicKeyBase64: bytesToBase64(
      input.keys.encapsulationPublicKey,
    ),
    identityTrustDomain,
    provenance: "self",
    signingPublicKeyBase64: bytesToBase64(input.keys.signingPublicKey),
    userId: input.userId,
  } as const;
  // Pinning makes the views of the page read again, so only a failed one is repeated.
  const identity = JSON.stringify(binding);
  const known = ownLinksByClient.get(input.client);
  if (known?.identity === identity) return known.fingerprint;
  const fingerprint = input.client
    .dispatch({ input: binding, method: "setIdentityAccountBinding" })
    .then((result) => {
      if (result.kind !== "identityAccountBinding") {
        throw new Error("The engine did not confirm the user's own identity");
      }
      return result.binding.bundleFingerprint;
    });
  const asked = { fingerprint, identity };
  ownLinksByClient.set(input.client, asked);
  fingerprint.catch(() => {
    if (ownLinksByClient.get(input.client) === asked) {
      ownLinksByClient.delete(input.client);
    }
  });
  return fingerprint;
}

export async function resolveEngineVerifiedIdentity(input: {
  readonly apiBaseUrl?: string | undefined;
  readonly client: EngineClient;
  readonly sdk: Tearleads;
  readonly userId: string;
}): Promise<ResolvedUserIdentity | null> {
  const own = ownIdentityKeys(input.sdk, input.userId);
  if (own) {
    return {
      encapsulationKeyFingerprint: await toFingerprint(
        own.encapsulationPublicKey,
      ),
      encapsulationPublicKey: bytesToBase64(own.encapsulationPublicKey),
      signingKeyFingerprint: await toFingerprint(own.signingPublicKey),
      signingPublicKey: bytesToBase64(own.signingPublicKey),
      userId: input.userId,
    };
  }
  return resolvePinnedIdentity(input);
}

/** The identity of a user whose link this install has checked before. */
async function resolvePinnedIdentity(input: {
  readonly apiBaseUrl?: string | undefined;
  readonly client: EngineClient;
  readonly sdk: Tearleads;
  readonly userId: string;
}): Promise<VerifiedUserIdentity | null> {
  const cache = getVerifiedIdentityCache(input.client);
  const cached = cache.get(input.userId);
  if (cached) {
    return cached;
  }
  if (input.apiBaseUrl) {
    await ensureAuthenticatedEngineSyncSession(
      input.client,
      input.apiBaseUrl,
      input.sdk,
    );
  }
  try {
    const pin = await runEngineRemoteOrgWorkflow(input.client, {
      operation: "importVerifiedUser",
      pinOnly: true,
      provenance: "link",
      userId: input.userId,
    });
    if (readRecordField(pin, "found") !== true) {
      return null;
    }
    const resolved = readVerifiedIdentity(pin, input.userId);
    if (resolved) cache.set(input.userId, resolved);
    return resolved;
  } catch {
    return null;
  }
}

/**
 * A link to `userId`, or null if this install cannot vouch for that user's keys.
 * The first link to the signed-in user also pins their own keys in the engine.
 */
export async function createEngineIdentityLinkForUser(input: {
  readonly apiBaseUrl: string;
  readonly appUrl: string;
  readonly client: EngineClient;
  readonly sdk: Tearleads;
  readonly userId: string;
}): Promise<string | null> {
  const { client, userId } = input;
  const identityTrustDomain = requireIdentityTrustDomain(input.apiBaseUrl);
  const keys = ownIdentityKeys(input.sdk, userId);
  // A pin is for good, so a user id that only this device has chosen gets none.
  if (keys && !input.sdk.session.userIdAcknowledged) return null;
  const fingerprint = keys
    ? await readOwnBundleFingerprint({
        apiBaseUrl: input.apiBaseUrl,
        client,
        keys,
        userId,
      })
    : (await resolvePinnedIdentity(input))?.bundleFingerprint;
  if (!fingerprint) return null;
  const token = encodeIdentityLinkToken({
    fingerprint,
    identityTrustDomain,
    userId,
  });
  return `${input.appUrl.replace(/\/+$/u, "")}${IDENTITY_LINK_PATH}${token}`;
}
