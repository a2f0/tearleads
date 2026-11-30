import { mkdirSync } from "node:fs";
import { join } from "node:path";
import {
  CorruptedIdentityIndexError,
  decodeIdentityIndex,
  encodeIdentityIndex,
  formatIdentitySummary,
  normalizeIdentityLabel,
  resolveIdentitySelector,
  type SavedIdentity,
  salvageFingerprintsFromRawIndex,
  type TargetIdentityIndex,
} from "./identityIndex";
import { plural } from "./plural";
import type { RecoveryKeyStore } from "./recoveryKeyStore";
import { isSigningFingerprint, shortFingerprint } from "./signingFingerprint";
import { acquireStoreLock, StoreBusyError } from "./storage/storageLock";
import { listStores } from "./storage/storagePaths";
import type { TargetName } from "./targets";

export interface IdentityLockOptions {
  /** Data directory hosting the transient per-target index lock, when present. */
  readonly dataDir?: string | null | undefined;
  readonly waitMs?: number | undefined;
}

export interface ResolvedSavedIdentity {
  readonly identity: SavedIdentity;
  readonly recoveryKey: string;
}

export type RemoveIdentityResult =
  | { readonly legacyRemoved: boolean; readonly status: "none" }
  | {
      readonly identity: SavedIdentity;
      readonly keyRemoved: boolean;
      readonly legacyRemoved: boolean;
      readonly remainingCount: number;
      readonly status: "removed";
      readonly wasActive: boolean;
    };

export type RemoveAllIdentitiesResult =
  | { readonly legacyRemoved: boolean; readonly status: "none" }
  | {
      readonly legacyRemoved: boolean;
      readonly salvagedKeys: number;
      readonly status: "damaged-index-cleared";
    }
  | {
      readonly legacyRemoved: boolean;
      readonly removedEntries: number;
      readonly removedKeys: number;
      readonly status: "removed";
    };

const EMPTY_INDEX: TargetIdentityIndex = { active: null, identities: [] };

// Serializes same-process index mutations even when no dataDir lock exists.
const inProcessLocks = new Map<string, Promise<void>>();

async function withProcessQueue<T>(
  key: string,
  work: () => Promise<T>,
): Promise<T> {
  const previous = inProcessLocks.get(key) ?? Promise.resolve();
  const { promise: current, resolve: release } = Promise.withResolvers<void>();
  const tail = previous.then(() => current);
  inProcessLocks.set(key, tail);
  await previous;
  try {
    return await work();
  } finally {
    release();
    if (inProcessLocks.get(key) === tail) inProcessLocks.delete(key);
  }
}

async function tryAcquireIndexFileLock(
  dataDir: string,
  target: TargetName,
  options: IdentityLockOptions | undefined,
  bestEffortFilesystem: boolean,
) {
  try {
    // Leave dataDir itself as the user set it up (matching ensureStoreDirectories).
    mkdirSync(dataDir, { mode: 0o700, recursive: true });
    const lockFile = join(dataDir, `.${target}-identities.lock`);
    return await acquireStoreLock(
      lockFile,
      options?.waitMs === undefined ? {} : { waitMs: options.waitMs },
    );
  } catch (error) {
    if (error instanceof StoreBusyError) {
      throw new Error(
        `Another tearleads command is updating the saved identities for ${target}. Wait for it to finish, then try again.`,
        { cause: error },
      );
    }
    // Logout must still remove keys from the Keychain/keyring even when
    // dataDir is unwritable or unavailable.
    if (bestEffortFilesystem) return null;
    throw error;
  }
}

/**
 * Serializes index read-modify-write mutations per target: always within this
 * process, and across processes via a transient lock file inside `dataDir`
 * (removed on release, leaving `<dataDir>/<target>` untouched).
 */
async function withIdentityIndexLock<T>(
  target: TargetName,
  options: IdentityLockOptions | undefined,
  bestEffortFilesystem: boolean,
  work: () => Promise<T>,
): Promise<T> {
  const dataDir = options?.dataDir ?? null;
  const queueKey = `${dataDir ?? ""}\0${target}`;
  return withProcessQueue(queueKey, async () => {
    if (dataDir === null) return work();
    const lock = await tryAcquireIndexFileLock(
      dataDir,
      target,
      options,
      bestEffortFilesystem,
    );
    try {
      return await work();
    } finally {
      lock?.release();
    }
  });
}

/** Loads the saved-identity index for `target`; empty when none exists. */
export async function loadIdentityIndex(
  keyStore: RecoveryKeyStore,
  target: TargetName,
): Promise<TargetIdentityIndex> {
  const raw = await keyStore.readIndex(target);
  return raw === null ? EMPTY_INDEX : decodeIdentityIndex(raw, target);
}

function checkLabelConflict(
  index: TargetIdentityIndex,
  target: TargetName,
  signingFingerprint: string,
  label: string,
): void {
  const lowered = label.toLowerCase();
  const conflict = index.identities.find(
    (entry) =>
      entry.signingFingerprint !== signingFingerprint &&
      entry.label?.toLowerCase() === lowered,
  );
  if (conflict) {
    throw new Error(
      `Label "${label}" is already used by identity ${shortFingerprint(conflict.signingFingerprint)} on ${target}. Choose another label.`,
    );
  }
}

/** Throws if another saved identity on `target` already holds `label`. */
export async function assertLabelAvailable(
  keyStore: RecoveryKeyStore,
  target: TargetName,
  signingFingerprint: string,
  label: string,
): Promise<void> {
  const index = await loadIdentityIndex(keyStore, target);
  checkLabelConflict(index, target, signingFingerprint, label);
}

/**
 * Saves an identity's recovery key and updates the target's index, making the
 * saved identity active. Existing labels are preserved unless `label` replaces
 * them. A failed index write rolls back a newly created recovery key.
 */
export async function saveIdentity(
  keyStore: RecoveryKeyStore,
  target: TargetName,
  input: {
    readonly label?: string | undefined;
    readonly recoveryKey: string;
    readonly signingFingerprint: string;
    readonly userId: string;
  },
  lockOptions?: IdentityLockOptions,
): Promise<SavedIdentity> {
  if (!isSigningFingerprint(input.signingFingerprint)) {
    throw new Error("A saved identity requires a valid signing fingerprint.");
  }
  const label =
    input.label === undefined ? undefined : normalizeIdentityLabel(input.label);
  return withIdentityIndexLock(target, lockOptions, false, async () => {
    const current = await loadIdentityIndex(keyStore, target);
    if (label !== undefined) {
      checkLabelConflict(current, target, input.signingFingerprint, label);
    }
    const existing = current.identities.find(
      (entry) => entry.signingFingerprint === input.signingFingerprint,
    );
    const nextLabel = label ?? existing?.label;
    const saved: SavedIdentity = {
      ...(nextLabel === undefined ? {} : { label: nextLabel }),
      signingFingerprint: input.signingFingerprint,
      userId: input.userId,
    };
    const nextIdentities = existing
      ? current.identities.map((entry) =>
          entry.signingFingerprint === input.signingFingerprint ? saved : entry,
        )
      : [...current.identities, saved];
    const nextIndex: TargetIdentityIndex = {
      active: input.signingFingerprint,
      identities: nextIdentities,
    };
    await keyStore.save(target, input.signingFingerprint, input.recoveryKey);
    try {
      await keyStore.saveIndex(target, encodeIdentityIndex(nextIndex));
    } catch (error) {
      if (!existing) {
        await keyStore
          .remove(target, input.signingFingerprint)
          .catch(() => undefined);
      }
      throw error;
    }
    return saved;
  });
}

/** Switches the active saved identity for `target`. */
export async function switchActiveIdentity(
  keyStore: RecoveryKeyStore,
  target: TargetName,
  selector: string,
  lockOptions?: IdentityLockOptions,
): Promise<{ readonly changed: boolean; readonly identity: SavedIdentity }> {
  return withIdentityIndexLock(target, lockOptions, false, async () => {
    const index = await loadIdentityIndex(keyStore, target);
    const identity = resolveIdentitySelector(index, selector, target);
    if (index.active === identity.signingFingerprint) {
      return { changed: false, identity };
    }
    await keyStore.saveIndex(
      target,
      encodeIdentityIndex({
        active: identity.signingFingerprint,
        identities: index.identities,
      }),
    );
    return { changed: true, identity };
  });
}

/** Loads the active saved identity, or the one named by `selector`. */
export async function loadSavedIdentity(
  keyStore: RecoveryKeyStore,
  target: TargetName,
  selector?: string,
): Promise<ResolvedSavedIdentity> {
  const index = await loadIdentityIndex(keyStore, target);
  let identity: SavedIdentity;
  if (selector !== undefined) {
    identity = resolveIdentitySelector(index, selector, target);
  } else if (index.identities.length === 0) {
    throw new Error(
      `Not signed in to ${target}. Run \`tearleads login --env ${target}\` first.`,
    );
  } else if (index.active === null) {
    throw new Error(
      `No active identity for ${target} (${plural(index.identities.length, "saved identity", "saved identities")}). Run \`tearleads switch <identity> --env ${target}\` or pass \`--identity <identity>\`.`,
    );
  } else {
    const active = index.identities.find(
      (entry) => entry.signingFingerprint === index.active,
    );
    if (!active) throw new CorruptedIdentityIndexError(target);
    identity = active;
  }
  const recoveryKey = await keyStore.read(target, identity.signingFingerprint);
  if (!recoveryKey) {
    throw new Error(
      `The saved recovery key for ${formatIdentitySummary(identity)} on ${target} is missing from ${keyStore.label}. Run \`tearleads login --env ${target}\` to save it again, or \`tearleads logout ${shortFingerprint(identity.signingFingerprint)} --env ${target}\` to remove the entry.`,
    );
  }
  return { identity, recoveryKey };
}

/**
 * Removes one saved identity's recovery key and updates the target's index.
 * Removing the active identity leaves no active identity until the user picks
 * another, so commands never silently act on a different account. Whenever no
 * saved identities remain for `target` (empty index or after removing the last
 * one), also deletes any legacy single-key item stored under `<target>`.
 */
export async function removeSavedIdentity(
  keyStore: RecoveryKeyStore,
  target: TargetName,
  selector?: string,
  lockOptions?: IdentityLockOptions,
): Promise<RemoveIdentityResult> {
  return withIdentityIndexLock(target, lockOptions, true, async () => {
    const index = await loadIdentityIndex(keyStore, target);
    let targetIdentity: SavedIdentity;
    if (selector !== undefined) {
      targetIdentity = resolveIdentitySelector(index, selector, target);
    } else if (index.identities.length === 0) {
      const legacyRemoved = await keyStore.removeLegacy(target);
      return { legacyRemoved, status: "none" };
    } else if (index.active === null) {
      throw new Error(
        `No active identity for ${target} (${plural(index.identities.length, "saved identity", "saved identities")}). Pass an identity to log out, or use --all to remove every saved identity.`,
      );
    } else {
      const active = index.identities.find(
        (entry) => entry.signingFingerprint === index.active,
      );
      if (!active) throw new CorruptedIdentityIndexError(target);
      targetIdentity = active;
    }
    const keyRemoved = await keyStore.remove(
      target,
      targetIdentity.signingFingerprint,
    );
    const remaining = index.identities.filter(
      (entry) => entry.signingFingerprint !== targetIdentity.signingFingerprint,
    );
    const wasActive = index.active === targetIdentity.signingFingerprint;
    let legacyRemoved = false;
    if (remaining.length === 0) {
      await keyStore.removeIndex(target);
      legacyRemoved = await keyStore.removeLegacy(target);
    } else {
      await keyStore.saveIndex(
        target,
        encodeIdentityIndex({
          active: wasActive ? null : index.active,
          identities: remaining,
        }),
      );
    }
    return {
      identity: targetIdentity,
      keyRemoved,
      legacyRemoved,
      remainingCount: remaining.length,
      status: "removed",
      wasActive,
    };
  });
}

async function removeIndexedKeys(
  keyStore: RecoveryKeyStore,
  target: TargetName,
  index: TargetIdentityIndex,
): Promise<number> {
  const removedFingerprints = new Set<string>();
  let removedKeys = 0;
  try {
    for (const entry of index.identities) {
      if (await keyStore.remove(target, entry.signingFingerprint)) {
        removedKeys += 1;
      }
      removedFingerprints.add(entry.signingFingerprint);
    }
    return removedKeys;
  } catch (error) {
    if (removedFingerprints.size > 0) {
      const remaining = index.identities.filter(
        (entry) => !removedFingerprints.has(entry.signingFingerprint),
      );
      const nextActive =
        index.active !== null && !removedFingerprints.has(index.active)
          ? index.active
          : null;
      await keyStore
        .saveIndex(
          target,
          encodeIdentityIndex({ active: nextActive, identities: remaining }),
        )
        .catch(() => undefined);
    }
    throw error;
  }
}

async function clearDamagedIndexAndSalvageKeys(
  keyStore: RecoveryKeyStore,
  target: TargetName,
  raw: string,
  dataDir: string | null | undefined,
): Promise<RemoveAllIdentitiesResult> {
  const candidates = new Set<string>(salvageFingerprintsFromRawIndex(raw));
  if (dataDir) {
    try {
      for (const store of listStores(dataDir, target)) {
        candidates.add(store.signingFingerprint);
      }
    } catch {
      // Never let a symlinked or unreadable dataDir block Keychain cleanup.
    }
  }
  let salvagedKeys = 0;
  for (const fingerprint of candidates) {
    if (await keyStore.remove(target, fingerprint)) salvagedKeys += 1;
  }
  await keyStore.removeIndex(target);
  const legacyRemoved = await keyStore.removeLegacy(target);
  return { legacyRemoved, salvagedKeys, status: "damaged-index-cleared" };
}

/**
 * Removes every saved identity, the target's index, and any pre-multi-identity
 * single-key item from `keyStore`. Also clears a damaged (non-future-version)
 * index after best-effort salvaging any discoverable recovery keys.
 */
export async function removeAllSavedIdentities(
  keyStore: RecoveryKeyStore,
  target: TargetName,
  lockOptions?: IdentityLockOptions,
): Promise<RemoveAllIdentitiesResult> {
  return withIdentityIndexLock(target, lockOptions, true, async () => {
    const raw = await keyStore.readIndex(target);
    if (raw === null) {
      const legacyRemoved = await keyStore.removeLegacy(target);
      return { legacyRemoved, status: "none" };
    }
    let index: TargetIdentityIndex;
    try {
      index = decodeIdentityIndex(raw, target);
    } catch (error) {
      if (!(error instanceof CorruptedIdentityIndexError)) throw error;
      return clearDamagedIndexAndSalvageKeys(
        keyStore,
        target,
        raw,
        lockOptions?.dataDir,
      );
    }
    const removedKeys = await removeIndexedKeys(keyStore, target, index);
    await keyStore.removeIndex(target);
    const legacyRemoved = await keyStore.removeLegacy(target);
    return {
      legacyRemoved,
      removedEntries: index.identities.length,
      removedKeys,
      status: "removed",
    };
  });
}
