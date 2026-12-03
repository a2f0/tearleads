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

function rollback(userId: string): KeyingVerificationError {
  return new KeyingVerificationError(
    "rollback",
    `the served device chain of ${userId} is behind the one verified`,
  );
}

function equivocation(userId: string): KeyingVerificationError {
  return new KeyingVerificationError(
    "equivocation",
    `the served device chain of ${userId} conflicts with the one verified`,
  );
}

type ChainHead = NonNullable<UserDeviceChainPage["head"]>;

/**
 * The head a served page asks this reader to reach, or null when the chain
 * already verified is all the server holds. The head must agree with what was
 * verified: a shorter chain, or a different state at a version already held,
 * is a conflicting history.
 */
function servedHead(
  userId: string,
  page: UserDeviceChainPage,
  progress: UserDeviceChainProgress | null,
): ChainHead | null {
  const held = progress?.stateHashes.length ?? 0;
  if (!page.head) {
    if (held > 0 || page.links.length > 0) throw equivocation(userId);
    return null;
  }
  if (page.head.version < held) throw rollback(userId);
  if (page.head.version > held) return page.head;
  if (
    progress?.stateHashes[held - 1] !== page.head.stateHash ||
    page.links.length > 0
  ) {
    throw equivocation(userId);
  }
  return null;
}

/**
 * Checks a page's head against the one an earlier page of the same read
 * announced. A chain may grow during a read; it may not shrink, to nothing
 * more to add or to a smaller head, or announce another state at that head.
 */
function assertHeadFollows(
  userId: string,
  earlier: ChainHead | null,
  head: ChainHead | null,
): void {
  if (!earlier) return;
  if (!head || head.version < earlier.version) throw rollback(userId);
  if (
    head.version === earlier.version &&
    head.stateHash !== earlier.stateHash
  ) {
    throw equivocation(userId);
  }
}

/** Whether `progress` holds every head a read's pages announced. */
function reachedHeads(
  userId: string,
  progress: UserDeviceChainProgress,
  heads: readonly ChainHead[],
): boolean {
  for (const head of heads) {
    const hash = progress.stateHashes[head.version - 1];
    if (hash !== undefined && hash !== head.stateHash) {
      throw equivocation(userId);
    }
  }
  const last = heads.at(-1);
  if (!last || progress.stateHashes.length < last.version) return false;
  // Links past the head a page announced with them are not that page's.
  if (progress.stateHashes.length > last.version) throw equivocation(userId);
  return true;
}

/** Extends `verified` with the links the server holds past it. */
async function extendChain(
  source: UserDeviceChainSource,
  identity: TrustedUserIdentity,
  verified: UserDeviceChainProgress | null,
): Promise<UserDeviceChainProgress | null> {
  const { userId } = identity;
  const root = {
    userId,
    rootSigningPublicKey: identity.signingPublicKey,
    rootRecoveryPublicKey: identity.encapsulationPublicKey,
  };
  let progress = verified;
  const heads: ChainHead[] = [];
  for (let pages = 0; pages < MAX_CHAIN_PAGES; pages += 1) {
    const page = await source.loadPage(
      userId,
      progress?.stateHashes.length ?? 0,
    );
    const head = servedHead(userId, page, progress);
    assertHeadFollows(userId, heads.at(-1) ?? null, head);
    if (!head) return progress;
    heads.push(head);
    if (page.links.length === 0) break;
    const advanced = await verifyUserDeviceChain({
      identity: root,
      links: page.links,
      progress,
    });
    if (!advanced.ok) throw advanced.error;
    progress = advanced.value;
    if (reachedHeads(userId, progress, heads)) return progress;
  }
  throw new ProjectionDependencyUnavailableError(
    `the served device chain of ${userId} does not reach its head`,
  );
}

/**
 * Resolves device signers from each user's chain, verified from the user's
 * trusted root identity and held for the life of the resolver. A citation of
 * a state not yet held reads the links the server has added since.
 *
 * Reads of one user's chain run one at a time, each extending what the last
 * verified, so two citations arriving together cannot verify two histories.
 */
export function createDeviceSignerResolver(
  source: UserDeviceChainSource,
): DeviceSignerResolver {
  const chains = new Map<string, UserDeviceChainProgress>();
  const reads = new Map<string, Promise<unknown>>();
  /** The chain holding `stateHash`, reading what the server added if needed. */
  const chainHolding = (
    key: string,
    identity: TrustedUserIdentity,
    stateHash: string,
  ) => {
    const read = (reads.get(key) ?? Promise.resolve())
      .catch(() => undefined)
      .then(async () => {
        const held = chains.get(key) ?? null;
        // The read this one waited for may already have brought the state.
        if (held?.stateHashes.includes(stateHash)) return held;
        const extended = await extendChain(source, identity, held);
        if (extended) chains.set(key, extended);
        return extended;
      });
    reads.set(key, read);
    const forget = () => {
      if (reads.get(key) === read) reads.delete(key);
    };
    read.then(forget, forget);
    return read;
  };
  return async (identity, citation) => {
    // A chain is verified from one root, so it is held for that root: the
    // same user under another trusted root starts from nothing.
    const key = [
      identity.identityTrustDomain,
      identity.userId,
      identity.signingKeyFingerprint,
      identity.encapsulationKeyFingerprint,
    ].join("\n");
    const held = chains.get(key);
    const progress = held?.stateHashes.includes(citation.stateHash)
      ? held
      : await chainHolding(key, identity, citation.stateHash);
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
