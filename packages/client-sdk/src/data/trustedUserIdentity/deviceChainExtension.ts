import {
  KeyingVerificationError,
  type UserDeviceChainProgress,
  type UserDeviceStateLink,
  verifyUserDeviceChain,
} from "@tearleads/crypto";
import { ProjectionDependencyUnavailableError } from "../shared/dependencyUnavailable";
import type { ValidatedUserIdentityCandidate } from "./types";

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

export function rollback(userId: string): KeyingVerificationError {
  return new KeyingVerificationError(
    "rollback",
    `the served device chain of ${userId} is behind the one verified`,
  );
}

export function equivocation(userId: string): KeyingVerificationError {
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
  identity: ValidatedUserIdentityCandidate,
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

/** What a read of the server leaves a reader with. */
export interface ChainRead {
  readonly progress: UserDeviceChainProgress | null;
  /** A restored chain was refused, and the chain was read from genesis. */
  readonly refused: boolean;
}

/**
 * Reads what the server holds past the chain a reader starts from: `held`,
 * which this process verified, or else `restored`, which the checkpoint store
 * kept from an earlier one. Starting from either, an unchanged head costs one
 * page with no links, and a head that moved verifies only the links past it.
 *
 * A restored chain may only spare work. If anything but an unreachable server
 * stops a read that starts from one (a link it does not verify, a head it
 * contradicts, a fault), the chain is read again from genesis, as a device
 * that stored nothing reads it, and that read's verdict stands. `refused`
 * then tells the caller to replace what is stored.
 */
export async function readChainPast(
  source: UserDeviceChainSource,
  identity: ValidatedUserIdentityCandidate,
  held: UserDeviceChainProgress | null,
  restored: UserDeviceChainProgress | null,
): Promise<ChainRead> {
  if (held || !restored) {
    return {
      progress: await extendChain(source, identity, held),
      refused: false,
    };
  }
  try {
    return {
      progress: await extendChain(source, identity, restored),
      refused: false,
    };
  } catch (error) {
    if (error instanceof ProjectionDependencyUnavailableError) throw error;
    return {
      progress: await extendChain(source, identity, null),
      refused: true,
    };
  }
}
