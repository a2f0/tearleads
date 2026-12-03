import {
  KeyingVerificationError,
  resolveUserDeviceSigner,
  type UserDeviceChainProgress,
  type UserDeviceStateLink,
  verifyUserDeviceChain,
} from "@tearleads/crypto";
import { ProjectionDependencyUnavailableError } from "../shared/dependencyUnavailable";
import type { DeviceSignerResolver, TrustedUserIdentity } from "./types";

/** One served page of a user's device chain, oldest link first. */
export interface UserDeviceChainPage {
  readonly head: {
    readonly version: number;
    readonly stateHash: string;
  } | null;
  readonly links: readonly UserDeviceStateLink[];
}

/**
 * Reads a user's device chain from the server. A transport or HTTP failure
 * throws `ProjectionDependencyUnavailableError`: it says nothing about the
 * chain.
 */
export interface UserDeviceChainSource {
  loadPage(userId: string, afterVersion: number): Promise<UserDeviceChainPage>;
}

/** A chain is capped at 8192 states and a page serves many; this bounds a read. */
const MAX_CHAIN_PAGES = 256;

function equivocation(userId: string): KeyingVerificationError {
  return new KeyingVerificationError(
    "equivocation",
    `the served device chain of ${userId} conflicts with the one verified`,
  );
}

/**
 * The version the served head asks this reader to reach, or null when the
 * chain already verified is all the server holds. The head must agree with
 * what was verified: a shorter chain, or a different state at a version
 * already held, is a conflicting history.
 */
function servedHeadVersion(
  userId: string,
  page: UserDeviceChainPage,
  progress: UserDeviceChainProgress | null,
): number | null {
  const held = progress?.stateHashes.length ?? 0;
  if (!page.head) {
    if (held > 0 || page.links.length > 0) throw equivocation(userId);
    return null;
  }
  if (page.head.version < held) {
    throw new KeyingVerificationError(
      "rollback",
      `the served device chain of ${userId} is behind the one verified`,
    );
  }
  if (page.head.version > held) return page.head.version;
  if (
    progress?.stateHashes[held - 1] !== page.head.stateHash ||
    page.links.length > 0
  ) {
    throw equivocation(userId);
  }
  return null;
}

/** Extends `verified` with the links the server holds past it. */
async function extendChain(
  source: UserDeviceChainSource,
  identity: TrustedUserIdentity,
  verified: UserDeviceChainProgress | null,
): Promise<UserDeviceChainProgress | null> {
  const root = {
    userId: identity.userId,
    rootSigningPublicKey: identity.signingPublicKey,
    rootRecoveryPublicKey: identity.encapsulationPublicKey,
  };
  let progress = verified;
  for (let pages = 0; pages < MAX_CHAIN_PAGES; pages += 1) {
    const page = await source.loadPage(
      identity.userId,
      progress?.stateHashes.length ?? 0,
    );
    const headVersion = servedHeadVersion(identity.userId, page, progress);
    if (headVersion === null) return progress;
    if (page.links.length === 0) break;
    const advanced = await verifyUserDeviceChain({
      identity: root,
      links: page.links,
      progress,
    });
    if (!advanced.ok) throw advanced.error;
    progress = advanced.value;
    const reached = progress.stateHashes.length;
    if (reached < headVersion) continue;
    // The links must end at the head the page announced.
    if (
      reached > headVersion ||
      progress.stateHashes[headVersion - 1] !== page.head?.stateHash
    ) {
      throw equivocation(identity.userId);
    }
    return progress;
  }
  throw new ProjectionDependencyUnavailableError(
    `the served device chain of ${identity.userId} does not reach its head`,
  );
}

/**
 * Resolves device signers from each user's chain, verified from the user's
 * trusted root identity and held for the life of the resolver. A citation of
 * a state not yet held reads the links the server has added since.
 */
export function createDeviceSignerResolver(
  source: UserDeviceChainSource,
): DeviceSignerResolver {
  const chains = new Map<string, UserDeviceChainProgress>();
  /** The chain held for `key` after reading what the server has added. */
  const refresh = async (key: string, identity: TrustedUserIdentity) => {
    const extended = await extendChain(
      source,
      identity,
      chains.get(key) ?? null,
    );
    // Another resolution may have read further meanwhile; keep the longer.
    const latest = chains.get(key);
    if (
      extended &&
      extended.stateHashes.length > (latest?.stateHashes.length ?? 0)
    ) {
      chains.set(key, extended);
    }
    return chains.get(key) ?? null;
  };
  return async (identity, citation) => {
    const key = `${identity.identityTrustDomain}\n${identity.userId}`;
    const held = chains.get(key);
    const progress = held?.stateHashes.includes(citation.stateHash)
      ? held
      : await refresh(key, identity);
    if (!progress) {
      throw new KeyingVerificationError(
        "missing_dependency",
        `${identity.userId} has no device chain for the cited signer`,
      );
    }
    const signer = resolveUserDeviceSigner({ ...citation, progress });
    if (!signer.ok) throw signer.error;
    return signer.value.signingPublicKey;
  };
}
