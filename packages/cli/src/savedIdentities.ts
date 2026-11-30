import { plural } from "./plural";
import type { RecoveryKeyStore } from "./recoveryKeyStore";
import {
  isSigningFingerprint,
  SHORT_FINGERPRINT_LENGTH,
  shortFingerprint,
} from "./signingFingerprint";
import type { TargetName } from "./targets";

export interface SavedIdentity {
  readonly label?: string | undefined;
  readonly signingFingerprint: string;
  readonly userId: string;
}

export interface TargetIdentityIndex {
  /** Active identity's signing fingerprint, or null when none is selected. */
  readonly active: string | null;
  readonly identities: readonly SavedIdentity[];
}

export interface ResolvedSavedIdentity {
  readonly identity: SavedIdentity;
  readonly recoveryKey: string;
}

export type RemoveIdentityResult =
  | { readonly status: "none" }
  | {
      readonly identity: SavedIdentity;
      readonly keyRemoved: boolean;
      readonly remainingCount: number;
      readonly status: "removed";
      readonly wasActive: boolean;
    };

const MAX_IDENTITY_LABEL_LENGTH = 64;
const INDEX_VERSION = 1;
const VERSIONED_INDEX_PATTERN = /^v(\d+)\.([A-Za-z0-9_-]+)$/u;
const HEX_PREFIX_PATTERN = /^[0-9a-f]{1,64}$/iu;
// Control characters and bidirectional overrides are rejected in local labels.
const UNSAFE_LABEL_CHARACTERS =
  /[\p{Cc}\u200e\u200f\u202a-\u202e\u2066-\u2069]/u;

const EMPTY_INDEX: TargetIdentityIndex = { active: null, identities: [] };

/** Validates and trims a local identity label (`--label`). */
export function normalizeIdentityLabel(raw: string): string {
  const label = raw.trim();
  if (label.length === 0) {
    throw new Error("--label cannot be empty.");
  }
  if (UNSAFE_LABEL_CHARACTERS.test(label)) {
    throw new Error("--label cannot contain control characters.");
  }
  if (label.length > MAX_IDENTITY_LABEL_LENGTH) {
    throw new Error(
      `--label must be at most ${MAX_IDENTITY_LABEL_LENGTH} characters.`,
    );
  }
  if (isSigningFingerprint(label.toLowerCase())) {
    throw new Error("--label cannot be a 64-character hex fingerprint.");
  }
  return label;
}

/** Short label used in single-line status messages. */
export function formatIdentitySummary(
  identity: SavedIdentity,
  prefixLength = SHORT_FINGERPRINT_LENGTH,
): string {
  const prefix = shortFingerprint(identity.signingFingerprint, prefixLength);
  return identity.label ? `${prefix} (${identity.label})` : prefix;
}

/** Shortest fingerprint prefix (>= 12 chars) unique across `identities`. */
export function displayPrefixLength(
  identities: readonly SavedIdentity[],
): number {
  let length = SHORT_FINGERPRINT_LENGTH;
  while (length < 64) {
    const prefixes = new Set(
      identities.map((entry) => entry.signingFingerprint.slice(0, length)),
    );
    if (prefixes.size === identities.length) return length;
    length += 1;
  }
  return 64;
}

/** One line in `tearleads identities` output. */
export function formatIdentityLine(
  identity: SavedIdentity,
  options: { readonly active: boolean; readonly prefixLength: number },
): string {
  const marker = options.active ? "*" : " ";
  const prefix = identity.signingFingerprint.slice(0, options.prefixLength);
  const label = identity.label ? `  ${identity.label}` : "";
  return `${marker} ${prefix}  ${identity.userId}${label}`;
}

/**
 * Encodes the target index as versioned base64url ASCII so neither macOS
 * `security find-generic-password -w` nor Linux Secret Service alters Unicode,
 * spaces, or punctuation inside labels.
 */
export function encodeIdentityIndex(index: TargetIdentityIndex): string {
  const payload = Buffer.from(JSON.stringify(index), "utf8").toString(
    "base64url",
  );
  return `v${INDEX_VERSION}.${payload}`;
}

function corruptedIndexError(target: TargetName): Error {
  return new Error(
    `Saved identities for ${target} could not be read; the stored index is damaged.`,
  );
}

function parseSavedIdentity(
  entry: unknown,
  target: TargetName,
  seenFingerprints: Set<string>,
  seenLabels: Set<string>,
): SavedIdentity {
  if (typeof entry !== "object" || entry === null) {
    throw corruptedIndexError(target);
  }
  const signingFingerprint = Reflect.get(entry, "signingFingerprint");
  const userId = Reflect.get(entry, "userId");
  const rawLabel = Reflect.get(entry, "label");
  if (
    typeof signingFingerprint !== "string" ||
    !isSigningFingerprint(signingFingerprint) ||
    seenFingerprints.has(signingFingerprint) ||
    typeof userId !== "string" ||
    userId.trim().length === 0
  ) {
    throw corruptedIndexError(target);
  }
  seenFingerprints.add(signingFingerprint);
  if (rawLabel === undefined) {
    return { signingFingerprint, userId };
  }
  if (typeof rawLabel !== "string") {
    throw corruptedIndexError(target);
  }
  let label: string;
  try {
    label = normalizeIdentityLabel(rawLabel);
  } catch {
    throw corruptedIndexError(target);
  }
  const lowered = label.toLowerCase();
  if (label !== rawLabel || seenLabels.has(lowered)) {
    throw corruptedIndexError(target);
  }
  seenLabels.add(lowered);
  return { label, signingFingerprint, userId };
}

/** Parses and validates a target's encoded saved-identity index. */
export function decodeIdentityIndex(
  raw: string,
  target: TargetName,
): TargetIdentityIndex {
  const match = VERSIONED_INDEX_PATTERN.exec(raw);
  if (!match?.[1] || !match[2]) {
    throw corruptedIndexError(target);
  }
  const version = Number(match[1]);
  if (version > INDEX_VERSION) {
    throw new Error(
      `Saved identities for ${target} were written by a newer version of tearleads. Update tearleads to use them.`,
    );
  }
  if (version !== INDEX_VERSION) {
    throw corruptedIndexError(target);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(match[2], "base64url").toString("utf8"));
  } catch {
    throw corruptedIndexError(target);
  }
  if (typeof parsed !== "object" || parsed === null) {
    throw corruptedIndexError(target);
  }
  const active = Reflect.get(parsed, "active");
  const rawIdentities = Reflect.get(parsed, "identities");
  if (
    (active !== null && typeof active !== "string") ||
    !Array.isArray(rawIdentities)
  ) {
    throw corruptedIndexError(target);
  }
  const seenFingerprints = new Set<string>();
  const seenLabels = new Set<string>();
  const identities = rawIdentities.map((entry) =>
    parseSavedIdentity(entry, target, seenFingerprints, seenLabels),
  );
  if (active !== null && !seenFingerprints.has(active)) {
    throw corruptedIndexError(target);
  }
  return { active, identities };
}

/** Matches a selector by exact label (case-insensitive) or unique hex prefix. */
export function resolveIdentitySelector(
  index: TargetIdentityIndex,
  selector: string,
  target: TargetName,
): SavedIdentity {
  const query = selector.trim();
  if (query.length === 0) {
    throw new Error("Identity cannot be empty.");
  }
  if (index.identities.length === 0) {
    throw new Error(
      `Not signed in to ${target}. Run \`tearleads login --env ${target}\` first.`,
    );
  }
  const lowered = query.toLowerCase();
  const byLabel = index.identities.find(
    (entry) => entry.label?.toLowerCase() === lowered,
  );
  if (byLabel) return byLabel;
  if (HEX_PREFIX_PATTERN.test(query)) {
    const matches = index.identities.filter((entry) =>
      entry.signingFingerprint.startsWith(lowered),
    );
    if (matches.length === 1 && matches[0]) return matches[0];
    if (matches.length > 1) {
      const prefixLength = displayPrefixLength(matches);
      throw new Error(
        `Identity "${query}" matches multiple saved identities on ${target}: ${matches.map((entry) => formatIdentitySummary(entry, prefixLength)).join(", ")}. Give a longer fingerprint prefix or a label.`,
      );
    }
  }
  throw new Error(
    `No saved identity on ${target} matches "${query}". Run \`tearleads identities --env ${target}\` to see saved identities.`,
  );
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
): Promise<SavedIdentity> {
  if (!isSigningFingerprint(input.signingFingerprint)) {
    throw new Error("A saved identity requires a valid signing fingerprint.");
  }
  const label =
    input.label === undefined ? undefined : normalizeIdentityLabel(input.label);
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
}

/** Switches the active saved identity for `target`. */
export async function switchActiveIdentity(
  keyStore: RecoveryKeyStore,
  target: TargetName,
  selector: string,
): Promise<{ readonly changed: boolean; readonly identity: SavedIdentity }> {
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
    if (!active) throw corruptedIndexError(target);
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
 * another, so commands never silently act on a different account.
 */
export async function removeSavedIdentity(
  keyStore: RecoveryKeyStore,
  target: TargetName,
  selector?: string,
): Promise<RemoveIdentityResult> {
  const index = await loadIdentityIndex(keyStore, target);
  let targetIdentity: SavedIdentity;
  if (selector !== undefined) {
    targetIdentity = resolveIdentitySelector(index, selector, target);
  } else if (index.identities.length === 0) {
    return { status: "none" };
  } else if (index.active === null) {
    throw new Error(
      `No active identity for ${target} (${plural(index.identities.length, "saved identity", "saved identities")}). Pass an identity to log out, or use --all to remove every saved identity.`,
    );
  } else {
    const active = index.identities.find(
      (entry) => entry.signingFingerprint === index.active,
    );
    if (!active) throw corruptedIndexError(target);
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
  if (remaining.length === 0) {
    await keyStore.removeIndex(target);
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
    remainingCount: remaining.length,
    status: "removed",
    wasActive,
  };
}

/** Removes every saved identity and the target's index from `keyStore`. */
export async function removeAllSavedIdentities(
  keyStore: RecoveryKeyStore,
  target: TargetName,
): Promise<{ readonly removedEntries: number; readonly removedKeys: number }> {
  const raw = await keyStore.readIndex(target);
  if (raw === null) return { removedEntries: 0, removedKeys: 0 };
  const index = decodeIdentityIndex(raw, target);
  const removedFingerprints = new Set<string>();
  let removedKeys = 0;
  try {
    for (const entry of index.identities) {
      if (await keyStore.remove(target, entry.signingFingerprint)) {
        removedKeys += 1;
      }
      removedFingerprints.add(entry.signingFingerprint);
    }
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
  await keyStore.removeIndex(target);
  return { removedEntries: index.identities.length, removedKeys };
}
