import { hasUnsafeCharacters } from "./printable";
import { IDENTITIES_SERVICE } from "./recoveryKeyStore";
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

/** Raised when a target's stored identity index cannot be parsed or validated. */
export class CorruptedIdentityIndexError extends Error {
  constructor(target: TargetName) {
    super(
      `Saved identities for ${target} could not be read; the stored index (${IDENTITIES_SERVICE} / ${target}) is damaged. Run \`tearleads logout --all --env ${target}\` to clear it.`,
    );
    this.name = "CorruptedIdentityIndexError";
  }
}

const MAX_IDENTITY_LABEL_LENGTH = 64;
const INDEX_VERSION = 1;
const VERSIONED_INDEX_PATTERN = /^v(\d+)\.([A-Za-z0-9_-]+)$/u;
// Require at least 4 hex characters for prefix matching so a mistyped short
// label that happens to be hex (such as "dad" or "bee") cannot hit an identity.
const HEX_PREFIX_PATTERN = /^[0-9a-f]{4,64}$/iu;
const FINGERPRINT_SCAN_PATTERN = /[0-9a-f]{64}/gu;

/** Validates and trims a local identity label (`--label`). */
export function normalizeIdentityLabel(raw: string): string {
  const label = raw.trim();
  if (label.length === 0) {
    throw new Error("--label cannot be empty.");
  }
  if (hasUnsafeCharacters(label)) {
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

/**
 * Best-effort extraction of 64-char hex signing fingerprints from a damaged
 * index string so `logout --all` can still remove salvageable Keychain entries.
 */
export function salvageFingerprintsFromRawIndex(raw: string): string[] {
  const found = new Set<string>();
  const scan = (text: string) => {
    for (const match of text.matchAll(FINGERPRINT_SCAN_PATTERN)) {
      found.add(match[0]);
    }
  };
  scan(raw);
  const dot = raw.indexOf(".");
  const payload = dot === -1 ? raw : raw.slice(dot + 1);
  if (/^[A-Za-z0-9_-]+$/u.test(payload)) {
    try {
      scan(Buffer.from(payload, "base64url").toString("utf8"));
    } catch {
      // Ignore undecodable payloads.
    }
  }
  return [...found];
}

function parseSavedIdentity(
  entry: unknown,
  target: TargetName,
  seenFingerprints: Set<string>,
  seenLabels: Set<string>,
): SavedIdentity {
  if (typeof entry !== "object" || entry === null) {
    throw new CorruptedIdentityIndexError(target);
  }
  const signingFingerprint: unknown = Reflect.get(entry, "signingFingerprint");
  const userId: unknown = Reflect.get(entry, "userId");
  const rawLabel: unknown = Reflect.get(entry, "label");
  if (
    typeof signingFingerprint !== "string" ||
    !isSigningFingerprint(signingFingerprint) ||
    seenFingerprints.has(signingFingerprint) ||
    typeof userId !== "string" ||
    userId.trim().length === 0
  ) {
    throw new CorruptedIdentityIndexError(target);
  }
  seenFingerprints.add(signingFingerprint);
  if (rawLabel === undefined) {
    return { signingFingerprint, userId };
  }
  if (typeof rawLabel !== "string") {
    throw new CorruptedIdentityIndexError(target);
  }
  let label: string;
  try {
    label = normalizeIdentityLabel(rawLabel);
  } catch {
    throw new CorruptedIdentityIndexError(target);
  }
  const lowered = label.toLowerCase();
  if (label !== rawLabel || seenLabels.has(lowered)) {
    throw new CorruptedIdentityIndexError(target);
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
    throw new CorruptedIdentityIndexError(target);
  }
  const version = Number(match[1]);
  if (version > INDEX_VERSION) {
    throw new Error(
      `Saved identities for ${target} (${IDENTITIES_SERVICE} / ${target}) were written by a newer version of tearleads. Update tearleads to use them.`,
    );
  }
  if (version !== INDEX_VERSION) {
    throw new CorruptedIdentityIndexError(target);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(match[2], "base64url").toString("utf8"));
  } catch {
    throw new CorruptedIdentityIndexError(target);
  }
  if (typeof parsed !== "object" || parsed === null) {
    throw new CorruptedIdentityIndexError(target);
  }
  const active: unknown = Reflect.get(parsed, "active");
  const rawIdentities: unknown = Reflect.get(parsed, "identities");
  if (
    (active !== null && typeof active !== "string") ||
    !Array.isArray(rawIdentities)
  ) {
    throw new CorruptedIdentityIndexError(target);
  }
  const seenFingerprints = new Set<string>();
  const seenLabels = new Set<string>();
  const identities = rawIdentities.map((entry: unknown) =>
    parseSavedIdentity(entry, target, seenFingerprints, seenLabels),
  );
  if (active !== null && !seenFingerprints.has(active)) {
    throw new CorruptedIdentityIndexError(target);
  }
  return { active, identities };
}

/**
 * Matches a selector by exact label (case-insensitive) or hex fingerprint
 * prefix (at least 4 hex characters). Refuses ambiguity whenever a selector
 * matches more than one saved identity — including when one identity's label
 * equals another's hex prefix.
 */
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
  const isHex = HEX_PREFIX_PATTERN.test(query);
  const matches = index.identities.filter(
    (entry) =>
      entry.label?.toLowerCase() === lowered ||
      (isHex && entry.signingFingerprint.startsWith(lowered)),
  );
  if (matches.length === 1 && matches[0]) return matches[0];
  if (matches.length > 1) {
    const prefixLength = displayPrefixLength(matches);
    throw new Error(
      `Identity "${query}" matches multiple saved identities on ${target}: ${matches.map((entry) => formatIdentitySummary(entry, prefixLength)).join(", ")}. Give a longer fingerprint prefix or a distinct label.`,
    );
  }
  throw new Error(
    `No saved identity on ${target} matches "${query}". Run \`tearleads identities --env ${target}\` to see saved identities.`,
  );
}
