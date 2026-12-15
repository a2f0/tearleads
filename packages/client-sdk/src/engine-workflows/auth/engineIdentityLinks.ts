import {
  canonicalIdentityTrustDomain,
  computeUserIdentityBundleFingerprint,
  decodeIdentityLink,
  encodeIdentityLinkToken,
  IDENTITY_LINK_PATH,
  toFingerprint,
} from "@tearleads/crypto";
import { base64ToBytes, bytesToBase64 } from "@tearleads/encoding";
import type { ResolvedUserIdentity } from "../../client";
import type { EngineClient } from "../../engine";
import type { Tearleads } from "../../Tearleads";
import {
  readNonEmptyString,
  readRecordField,
  runEngineRemoteOrgWorkflow,
} from "../engineRemoteWorkflow";
import { ensureAuthenticatedEngineSyncSession } from "./engineAuthSessionHelpers";

const verifiedIdentityLinksByClient = new WeakMap<
  EngineClient,
  Map<string, ResolvedUserIdentity>
>();

function getVerifiedIdentityCache(
  client: EngineClient,
): Map<string, ResolvedUserIdentity> {
  let cache = verifiedIdentityLinksByClient.get(client);
  if (!cache) {
    cache = new Map();
    verifiedIdentityLinksByClient.set(client, cache);
  }
  return cache;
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
  const expectedDomain = canonicalIdentityTrustDomain(input.apiBaseUrl);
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
  const signingPublicKey = readNonEmptyString(
    readRecordField(imported, "signingPublicKey"),
  );
  const signingKeyFingerprint = readNonEmptyString(
    readRecordField(imported, "signingKeyFingerprint"),
  );
  const encapsulationPublicKey = readNonEmptyString(
    readRecordField(imported, "encapsulationPublicKey"),
  );
  const encapsulationKeyFingerprint = readNonEmptyString(
    readRecordField(imported, "encapsulationKeyFingerprint"),
  );
  if (
    !signingPublicKey ||
    !signingKeyFingerprint ||
    !encapsulationPublicKey ||
    !encapsulationKeyFingerprint
  ) {
    throw new Error("Verified user identity response was incomplete");
  }
  const computedFingerprint = await computeUserIdentityBundleFingerprint({
    encapsulationPublicKey: base64ToBytes(encapsulationPublicKey),
    identityTrustDomain: expectedDomain,
    signingPublicKey: base64ToBytes(signingPublicKey),
    userId: expectation.userId,
  });
  if (computedFingerprint !== expectation.fingerprint) {
    throw new Error(IDENTITY_KEYS_MISMATCH_MESSAGE);
  }
  const resolved: ResolvedUserIdentity = {
    encapsulationKeyFingerprint,
    encapsulationPublicKey,
    signingKeyFingerprint,
    signingPublicKey,
    userId: expectation.userId,
  };
  cache.set(expectation.userId, resolved);
  return resolved;
}

export async function resolveEngineVerifiedIdentity(input: {
  readonly apiBaseUrl?: string | undefined;
  readonly client: EngineClient;
  readonly sdk: Tearleads;
  readonly userId: string;
}): Promise<ResolvedUserIdentity | null> {
  const runtime = input.sdk.runtime.input();
  const selfUserId = runtime.auth.userId ?? input.sdk.session.userId;
  if (selfUserId === input.userId) {
    const signingPublicKey =
      runtime.crypto.signingKeyPair?.signingPublicKey ??
      input.sdk.identity.signingKeyPair?.signingPublicKey ??
      input.sdk.identity.rootIdentity?.signingPublicKey ??
      null;
    const encapsulationPublicKey =
      runtime.crypto.encapsulationKeyPair?.publicKey ??
      input.sdk.identity.encapsulationKeyPair?.publicKey ??
      input.sdk.identity.rootIdentity?.encapsulationPublicKey ??
      null;
    if (signingPublicKey && encapsulationPublicKey) {
      return {
        encapsulationKeyFingerprint: await toFingerprint(
          encapsulationPublicKey,
        ),
        encapsulationPublicKey: bytesToBase64(encapsulationPublicKey),
        signingKeyFingerprint: await toFingerprint(signingPublicKey),
        signingPublicKey: bytesToBase64(signingPublicKey),
        userId: input.userId,
      };
    }
  }
  const cached = getVerifiedIdentityCache(input.client).get(input.userId);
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
    const signingPublicKey = readNonEmptyString(
      readRecordField(pin, "signingPublicKey"),
    );
    const signingKeyFingerprint = readNonEmptyString(
      readRecordField(pin, "signingKeyFingerprint"),
    );
    const encapsulationPublicKey = readNonEmptyString(
      readRecordField(pin, "encapsulationPublicKey"),
    );
    const encapsulationKeyFingerprint = readNonEmptyString(
      readRecordField(pin, "encapsulationKeyFingerprint"),
    );
    if (
      !signingPublicKey ||
      !signingKeyFingerprint ||
      !encapsulationPublicKey ||
      !encapsulationKeyFingerprint
    ) {
      return null;
    }
    const resolved: ResolvedUserIdentity = {
      encapsulationKeyFingerprint,
      encapsulationPublicKey,
      signingKeyFingerprint,
      signingPublicKey,
      userId: input.userId,
    };
    getVerifiedIdentityCache(input.client).set(input.userId, resolved);
    return resolved;
  } catch {
    return null;
  }
}

export async function createEngineIdentityLinkForUser(input: {
  readonly apiBaseUrl: string;
  readonly appUrl: string;
  readonly client: EngineClient;
  readonly sdk: Tearleads;
  readonly userId: string;
}): Promise<string | null> {
  const resolved = await resolveEngineVerifiedIdentity(input);
  if (!resolved) return null;
  const identityTrustDomain = canonicalIdentityTrustDomain(input.apiBaseUrl);
  const fingerprint = await computeUserIdentityBundleFingerprint({
    encapsulationPublicKey: base64ToBytes(resolved.encapsulationPublicKey),
    identityTrustDomain,
    signingPublicKey: base64ToBytes(resolved.signingPublicKey),
    userId: resolved.userId,
  });
  const token = encodeIdentityLinkToken({
    fingerprint,
    identityTrustDomain,
    userId: resolved.userId,
  });
  return `${input.appUrl.replace(/\/+$/u, "")}${IDENTITY_LINK_PATH}${token}`;
}
