import {
  assertUserDeviceChainExtendsCheckpoint,
  KeyingVerificationError,
  type ReferencedUserDeviceHead,
  referencedUserDeviceHeadFromProgress,
  resolveUserDeviceSigner,
  resolveUserEncryptionKey,
  type UserDeviceChainProgress,
  type UserDeviceStateCheckpoint,
  userDeviceChainMatchesReference,
} from "@tearleads/crypto";
import { ProjectionDependencyUnavailableError } from "../shared/dependencyUnavailable";
import {
  type CachedUserDeviceChainEntry,
  cacheVerifiedChain,
  createOperationChainReads,
  createUserDeviceChainMemoryCache,
  enqueueChainRead,
  heldProgressSatisfiesRequest,
  type UserDeviceChainMemoryCache,
} from "./deviceChainCache";
import {
  type ChainRead,
  equivocation,
  readChainPast,
  rollback,
  type UserDeviceChainSource,
} from "./deviceChainExtension";
import type {
  DeviceSignerResolver,
  TrustedUserIdentity,
  UserDeviceChainResolver,
  UserEncryptionKeyTarget,
  ValidatedUserIdentityCandidate,
} from "./types";
import {
  checkpointScopeForIdentity,
  persistVerifiedChainCheckpoint,
  type UserDeviceChainCheckpointReadScope,
  type UserDeviceChainCheckpointStore,
} from "./userDeviceChainCheckpointStore";

export interface UserDeviceChainResolverOptions {
  readonly checkpointStore?: UserDeviceChainCheckpointStore | undefined;
  readonly maxCachedChains?: number | undefined;
  readonly negativeTtlMs?: number | undefined;
  readonly now?: (() => number) | undefined;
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

/** A server with no chain for a user contradicts any chain verified before. */
function assertNoChainWasVerified(
  userId: string,
  held: UserDeviceChainProgress | null,
  checkpoint: UserDeviceStateCheckpoint | null,
): void {
  if (held) throw equivocation(userId);
  if (checkpoint) throw rollback(userId);
}

async function readAndPersistChain(input: {
  readonly cache: UserDeviceChainMemoryCache;
  readonly identity: ValidatedUserIdentityCandidate;
  readonly key: string;
  /** Called once a read of the server is verified and cached. */
  readonly onServerRead: () => void;
  readonly refresh: () => boolean;
  readonly requestedStateHash?: string | undefined;
  readonly satisfiedBy: (held: CachedUserDeviceChainEntry | null) => boolean;
  readonly scopedCheckpoints?: UserDeviceChainCheckpointReadScope | undefined;
  readonly source: UserDeviceChainSource;
}): Promise<UserDeviceChainProgress | null> {
  const heldEntry = input.cache.getEntry(input.key);
  if (input.satisfiedBy(heldEntry)) return heldEntry?.progress ?? null;
  const held = heldEntry?.progress ?? null;
  const scopedCheckpoints = input.scopedCheckpoints;
  const checkpointScope = checkpointScopeForIdentity(input.identity);
  // The stored chain is read only when this process holds none to extend.
  const stored = scopedCheckpoints
    ? await scopedCheckpoints.loadStored(checkpointScope, {
        withProgress: held === null,
      })
    : null;
  const checkpoint = stored?.checkpoint ?? null;
  const canReuseHeld = heldProgressSatisfiesRequest({
    checkpoint,
    held,
    refresh: input.refresh(),
    requestedStateHash: input.requestedStateHash,
  });
  // A chain restored from the store is where the read starts, never its
  // answer: the server is still asked for what follows it.
  const read: ChainRead =
    canReuseHeld && held
      ? { progress: held, refused: false }
      : await readChainPast(
          input.source,
          input.identity,
          held,
          stored?.progress ?? null,
        );
  const extended = read.progress;
  const latestHeld = input.cache.get(input.key);
  if (!extended) {
    assertNoChainWasVerified(input.identity.userId, latestHeld, checkpoint);
    return null;
  }
  if (checkpoint) assertUserDeviceChainExtendsCheckpoint(extended, checkpoint);
  const merged = mergeConsistentChainProgress(
    latestHeld,
    extended,
    input.identity.userId,
  );
  const cacheRead = (persistedScope: unknown) => {
    // Only a read whose result later calls are served counts as the
    // operation's own.
    if (!canReuseHeld || !held) input.onServerRead();
    return cacheVerifiedChain({
      cache: input.cache,
      key: input.key,
      merged,
      persistedScope,
      requestedStateHash: input.requestedStateHash,
    });
  };
  if (!scopedCheckpoints) return cacheRead(null);
  const saved = await persistVerifiedChainCheckpoint({
    progress: merged,
    replaceStoredProgress: read.refused,
    scope: checkpointScope,
    scopedCheckpoints,
    stored,
  });
  return saved ? cacheRead(scopedCheckpoints.scopeToken) : merged;
}

/**
 * Resolves device chains and device signers from each user's chain, verified
 * from the user's trusted root identity and held in a bounded LRU cache.
 * Verified head checkpoints persist via `options.checkpointStore` so rollback
 * and equivocation are caught across restarts and cache evictions, and unknown
 * `(userId, stateHash)` misses are negative-cached per fetched head version.
 * The store keeps the verified chain beside each checkpoint, so a chain this
 * process does not hold is extended from there instead of read from genesis.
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
  const operationReads = createOperationChainReads();

  const resolveUserDeviceChain: UserDeviceChainResolver = async (
    identity,
    resolveOptions,
  ) => {
    const key = chainKey(identity);
    const stateHash = resolveOptions?.stateHash;
    const operation = resolveOptions?.operation;
    // Asked again when a queued read runs: the read ahead of it may be the
    // operation's own.
    const refresh = () =>
      resolveOptions?.refresh === true && !operationReads.has(operation, key);
    const isHit = (entry: CachedUserDeviceChainEntry | null) =>
      cache.isHitForRequest({
        currentScopeToken: options?.checkpointStore
          ? () => options.checkpointStore?.currentScopeToken() ?? null
          : undefined,
        entry,
        key,
        stateHash,
      });
    const held = cache.getEntry(key);
    if (!refresh() && isHit(held)) return held?.progress ?? null;
    const scopedCheckpoints = options?.checkpointStore?.beginRead();
    return enqueueChainRead(reads, key, () =>
      readAndPersistChain({
        cache,
        identity,
        key,
        onServerRead: () => operationReads.note(operation, key),
        refresh,
        requestedStateHash: stateHash,
        satisfiedBy: (current) => !refresh() && isHit(current),
        scopedCheckpoints,
        source,
      }),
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
