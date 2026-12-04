import {
  assertUserDeviceChainExtendsCheckpoint,
  KeyingVerificationError,
  type ReferencedUserDeviceHead,
  referencedUserDeviceHeadFromProgress,
  resolveUserDeviceSigner,
  resolveUserEncryptionKey,
  type UserDeviceChainProgress,
  type UserDeviceStateLink,
  userDeviceChainMatchesReference,
  verifyUserDeviceChain,
} from "@tearleads/crypto";
import { ProjectionDependencyUnavailableError } from "../shared/dependencyUnavailable";
import {
  createUserDeviceChainMemoryCache,
  type UserDeviceChainMemoryCache,
} from "./deviceChainCache";
import type {
  DeviceSignerResolver,
  TrustedUserIdentity,
  UserDeviceChainResolver,
  UserEncryptionKeyTarget,
  ValidatedUserIdentityCandidate,
} from "./types";
import type { UserDeviceChainCheckpointStore } from "./userDeviceChainCheckpointStore";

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

export interface UserDeviceChainResolverOptions {
  readonly checkpointStore?: UserDeviceChainCheckpointStore | undefined;
  readonly maxCachedChains?: number | undefined;
  readonly negativeTtlMs?: number | undefined;
  readonly now?: (() => number) | undefined;
}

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

function assertSeedMatchesIdentity(
  candidate: UserDeviceChainProgress,
  identity: ValidatedUserIdentityCandidate,
): void {
  if (
    candidate.userId !== identity.userId ||
    candidate.rootSigningKeyFingerprint !== identity.signingKeyFingerprint ||
    candidate.rootRecoveryKeyFingerprint !==
      identity.encapsulationKeyFingerprint ||
    candidate.head.version < 1 ||
    candidate.head.version !== candidate.stateHashes.length
  ) {
    throw new KeyingVerificationError(
      "object_mismatch",
      `device chain progress does not match trusted identity for ${identity.userId}`,
    );
  }
}

function mergeConsistentChainProgress(
  held: UserDeviceChainProgress | null,
  candidate: UserDeviceChainProgress,
  userId: string,
): UserDeviceChainProgress {
  if (!held) return candidate;
  const shared = Math.min(
    held.stateHashes.length,
    candidate.stateHashes.length,
  );
  for (let i = 0; i < shared; i += 1) {
    if (held.stateHashes[i] !== candidate.stateHashes[i]) {
      throw equivocation(userId);
    }
  }
  return candidate.head.version > held.head.version ? candidate : held;
}

function chainKey(identity: ValidatedUserIdentityCandidate): string {
  return [
    identity.identityTrustDomain,
    identity.userId,
    identity.signingKeyFingerprint,
    identity.encapsulationKeyFingerprint,
  ].join("\n");
}

async function readAndPersistChain(input: {
  readonly cache: UserDeviceChainMemoryCache;
  readonly checkpointStore?: UserDeviceChainCheckpointStore | undefined;
  readonly identity: ValidatedUserIdentityCandidate;
  readonly key: string;
  readonly requestedStateHash?: string | undefined;
  readonly satisfiedBy: (held: UserDeviceChainProgress | null) => boolean;
  readonly source: UserDeviceChainSource;
}): Promise<UserDeviceChainProgress | null> {
  const held = input.cache.get(input.key);
  if (input.satisfiedBy(held)) return held;
  const scopedCheckpoints =
    input.checkpointStore?.beginRead?.() ?? input.checkpointStore;
  const checkpointScope = {
    identityTrustDomain: input.identity.identityTrustDomain,
    rootRecoveryKeyFingerprint: input.identity.encapsulationKeyFingerprint,
    rootSigningKeyFingerprint: input.identity.signingKeyFingerprint,
    userId: input.identity.userId,
  };
  const checkpoint = scopedCheckpoints
    ? await scopedCheckpoints.load(checkpointScope)
    : null;
  const extended = await extendChain(input.source, input.identity, held);
  const latestHeld = input.cache.get(input.key);
  if (!extended) {
    if (latestHeld) throw equivocation(input.identity.userId);
    if (checkpoint) throw rollback(input.identity.userId);
    return null;
  }
  if (checkpoint) {
    assertUserDeviceChainExtendsCheckpoint(extended, checkpoint);
  }
  const merged = mergeConsistentChainProgress(
    latestHeld,
    extended,
    input.identity.userId,
  );
  const headHash = merged.stateHashes[merged.head.version - 1];
  if (
    scopedCheckpoints &&
    headHash &&
    (!checkpoint || merged.head.version > checkpoint.version)
  ) {
    await scopedCheckpoints.save({
      ...checkpointScope,
      stateHash: headHash,
      version: merged.head.version,
    });
  }
  input.cache.set(input.key, merged);
  if (
    input.requestedStateHash &&
    !merged.stateHashes.includes(input.requestedStateHash)
  ) {
    input.cache.recordNegativeHash(
      input.key,
      merged.head.version,
      input.requestedStateHash,
    );
  }
  return merged;
}

/**
 * Resolves device chains and device signers from each user's chain, verified
 * from the user's trusted root identity and held in a bounded LRU cache.
 * Verified head checkpoints persist via `options.checkpointStore` so rollback
 * and equivocation are caught across restarts and cache evictions, and unknown
 * `(userId, stateHash)` misses are negative-cached per fetched head version.
 *
 * Reads of one user's chain run one at a time, each extending what the last
 * verified, so two requests arriving together cannot verify two histories.
 */
export function createUserDeviceChainResolver(
  source: UserDeviceChainSource,
  options?: UserDeviceChainResolverOptions,
): {
  readonly resolveDeviceSigner: DeviceSignerResolver;
  readonly resolveUserDeviceChain: UserDeviceChainResolver;
  readonly seedChain: (
    identity: ValidatedUserIdentityCandidate,
    progress: UserDeviceChainProgress,
  ) => void;
} {
  const cache = createUserDeviceChainMemoryCache(options);
  const reads = new Map<string, Promise<unknown>>();

  const readChain = (
    key: string,
    identity: ValidatedUserIdentityCandidate,
    satisfiedBy: (held: UserDeviceChainProgress | null) => boolean,
    requestedStateHash?: string,
  ): Promise<UserDeviceChainProgress | null> => {
    const read = (reads.get(key) ?? Promise.resolve())
      .catch(() => undefined)
      .then(() =>
        readAndPersistChain({
          cache,
          checkpointStore: options?.checkpointStore,
          identity,
          key,
          requestedStateHash,
          satisfiedBy,
          source,
        }),
      );
    reads.set(key, read);
    const forget = () => {
      if (reads.get(key) === read) reads.delete(key);
    };
    read.then(forget, forget);
    return read;
  };

  const resolveUserDeviceChain: UserDeviceChainResolver = async (
    identity,
    resolveOptions,
  ) => {
    const key = chainKey(identity);
    const held = cache.get(key);
    const stateHash = resolveOptions?.stateHash;
    const refresh = resolveOptions?.refresh === true;
    const isHit = (current: UserDeviceChainProgress | null) =>
      current !== null &&
      (!stateHash ||
        current.stateHashes.includes(stateHash) ||
        cache.isNegativeCached(key, current.head.version, stateHash));
    if (!refresh && isHit(held)) return held;
    return readChain(
      key,
      identity,
      (current) => !refresh && isHit(current),
      stateHash,
    );
  };

  const resolveDeviceSigner: DeviceSignerResolver = async (
    identity,
    citation,
  ) => {
    const progress = await resolveUserDeviceChain(identity, {
      stateHash: citation.stateHash,
    });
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

  /**
   * Seeds the in-memory cache with locally authored and verified progress
   * (such as genesis from `authorUserDeviceState` during registration).
   * Callers must only pass progress they authored or verified locally.
   */
  const seedChain = (
    identity: ValidatedUserIdentityCandidate,
    progress: UserDeviceChainProgress,
  ): void => {
    assertSeedMatchesIdentity(progress, identity);
    const key = chainKey(identity);
    const merged = mergeConsistentChainProgress(
      cache.get(key),
      progress,
      identity.userId,
    );
    cache.set(key, merged);
  };

  return { resolveDeviceSigner, resolveUserDeviceChain, seedChain };
}

export function createDeviceSignerResolver(
  source: UserDeviceChainSource,
): DeviceSignerResolver {
  return createUserDeviceChainResolver(source).resolveDeviceSigner;
}

export function resolveUserEncryptionTargetFromProgress(
  progress: UserDeviceChainProgress,
): UserEncryptionKeyTarget {
  const head = referencedUserDeviceHeadFromProgress(progress);
  const resolved = resolveUserEncryptionKey(progress);
  if (!resolved) {
    throw new KeyingVerificationError(
      "missing_dependency",
      `${progress.userId} has no active user encryption key`,
    );
  }
  return {
    userId: head.userId,
    userDeviceStateHash: head.userDeviceStateHash,
    userKeyEpoch: head.userKeyEpoch,
    keyFingerprint: head.keyFingerprint,
    publicKey: resolved.userEncryptionPublicKey,
  };
}

export async function resolveCurrentUserEncryptionTarget(input: {
  readonly identity: TrustedUserIdentity;
  readonly refresh?: boolean | undefined;
  readonly userDeviceChain?: UserDeviceChainResolver | undefined;
}): Promise<UserEncryptionKeyTarget> {
  if (!input.userDeviceChain) {
    throw new ProjectionDependencyUnavailableError(
      `User device chain resolver is unavailable for ${input.identity.userId}`,
    );
  }
  const progress = await input.userDeviceChain(
    input.identity,
    input.refresh ? { refresh: true } : undefined,
  );
  if (!progress) {
    throw new KeyingVerificationError(
      "missing_dependency",
      `${input.identity.userId} has no device chain`,
    );
  }
  return resolveUserEncryptionTargetFromProgress(progress);
}

export async function resolveUserEncryptionTargetForReference(input: {
  readonly identity: TrustedUserIdentity;
  readonly reference: ReferencedUserDeviceHead;
  readonly userDeviceChain?: UserDeviceChainResolver | undefined;
}): Promise<UserEncryptionKeyTarget> {
  if (!input.userDeviceChain) {
    throw new ProjectionDependencyUnavailableError(
      `User device chain resolver is unavailable for ${input.identity.userId}`,
    );
  }
  const progress = await input.userDeviceChain(input.identity, {
    stateHash: input.reference.userDeviceStateHash,
  });
  if (!progress) {
    throw new KeyingVerificationError(
      "missing_dependency",
      `${input.identity.userId} has no device chain`,
    );
  }
  if (
    !userDeviceChainMatchesReference({ progress, reference: input.reference })
  ) {
    throw new KeyingVerificationError(
      "object_mismatch",
      `User device reference does not match verified chain for ${input.identity.userId}`,
    );
  }
  const resolved = resolveUserEncryptionKey(
    progress,
    input.reference.userKeyEpoch,
  );
  if (!resolved) {
    throw new KeyingVerificationError(
      "missing_dependency",
      `${input.identity.userId} has no user encryption key for epoch ${input.reference.userKeyEpoch}`,
    );
  }
  return {
    userId: input.reference.userId,
    userDeviceStateHash: input.reference.userDeviceStateHash,
    userKeyEpoch: input.reference.userKeyEpoch,
    keyFingerprint: input.reference.keyFingerprint,
    publicKey: resolved.userEncryptionPublicKey,
  };
}
