import {
  canonicalIdentityTrustDomain,
  computeUserIdentityBundleFingerprint,
  decodeIdentityLink,
  encodeIdentityLinkToken,
  IDENTITY_LINK_PATH,
  type IdentityLinkExpectation,
} from "@tearleads/crypto";
import type { ValidatedUserIdentityCandidate } from "./types";

function invalidLink(): never {
  throw new Error("Enter a complete Tearleads identity link.");
}

function httpUrl(value: string): URL {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return invalidLink();
  }
  if (
    !["https:", "http:"].includes(url.protocol) ||
    url.username ||
    url.password
  )
    return invalidLink();
  return url;
}

export function parseIdentityLink(value: string): IdentityLinkExpectation {
  return decodeIdentityLink(value) ?? invalidLink();
}

/**
 * Versioned, domain-separated tuple over the canonical API origin, matching
 * how the engine pins identities and verifies incoming links even when
 * `identityTrustDomain` carries a base path.
 */
export async function identityLinkFingerprint(
  identity: ValidatedUserIdentityCandidate,
): Promise<string> {
  const origin = new URL(
    canonicalIdentityTrustDomain(identity.identityTrustDomain),
  ).origin;
  return computeUserIdentityBundleFingerprint({
    ...identity,
    identityTrustDomain: origin,
  });
}

export async function createIdentityLink(
  identity: ValidatedUserIdentityCandidate,
  appUrl: string,
): Promise<string> {
  const url = httpUrl(appUrl);
  url.pathname =
    IDENTITY_LINK_PATH +
    encodeIdentityLinkToken({
      identityTrustDomain: identity.identityTrustDomain,
      userId: identity.userId,
      fingerprint: await identityLinkFingerprint(identity),
    });
  url.search = "";
  url.hash = "";
  return url.href;
}
