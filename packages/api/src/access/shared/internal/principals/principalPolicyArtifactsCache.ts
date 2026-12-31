import { Buffer } from "node:buffer";
import {
  principalMemberEnvelopes,
  principalStatePayloads,
} from "@tearleads/api-shared/schema";
import type {
  ManagedRecipientPrincipalType,
  PrincipalStateMemberEnvelope,
} from "@tearleads/crypto";
import { compareCanonicalStrings } from "@tearleads/crypto";
import { sql } from "drizzle-orm";
import { ByteBudgetCache } from "../../../../utils/byteBudgetCache";
import { sha256Hex } from "../../../../utils/sha256";
import type { StoredPrincipalStatePayload } from "./principalStateRecords";

export interface CachedPrincipalPolicyArtifacts {
  readonly envelopesSha256: string;
  readonly memberEnvelopes: readonly PrincipalStateMemberEnvelope[];
  readonly payloadCiphertext: string | null;
  readonly payloadSha256: string | null;
}

/**
 * Process-local immutable policy-artifact cache bounded to 2 MiB per Workers
 * isolate (4 MiB combined with `principalHistoryProgressStore`; see
 * `docs/limits-soft.md`). Every read still executes a live MVCC SQL query
 * checking payload SHA-256 and netstring-framed envelope digest before reusing
 * cached bytes.
 */
const artifactsByState = new ByteBudgetCache<CachedPrincipalPolicyArtifacts>(
  2 * 1024 * 1024,
);

function artifactsCacheKey(
  principalType: ManagedRecipientPrincipalType,
  principalId: string,
  stateHash: string,
): string {
  return `${principalType}:${principalId}:${stateHash}`;
}

function netstringField(value: string, suffix: string): string {
  return `${Buffer.byteLength(value, "utf8")}:${value}${suffix}`;
}

/**
 * Canonical lowercase UUID ASCII order (`0-9` < `a-f` with fixed hyphens)
 * matches PostgreSQL's 16-byte `uuid` B-tree `ORDER BY user_id ASC`.
 */
function computeMemberEnvelopesDigest(
  envelopes: readonly PrincipalStateMemberEnvelope[],
): string {
  if (envelopes.length === 0) return "empty";
  const sorted = [...envelopes].sort((left, right) =>
    compareCanonicalStrings(
      left.userId.toLowerCase(),
      right.userId.toLowerCase(),
    ),
  );
  return sha256Hex(
    sorted
      .map(
        (e) =>
          netstringField(e.userId.toLowerCase(), ",") +
          netstringField(e.userDeviceStateHash, ",") +
          netstringField(String(e.userKeyEpoch), ",") +
          netstringField(e.memberKeyFingerprint, ",") +
          netstringField(e.kemCipherText, ",") +
          netstringField(e.wrappedKey, ";"),
      )
      .join(""),
  );
}

export function memberEnvelopesDigestSql(
  principalType: ManagedRecipientPrincipalType,
  principalId: string,
  stateHash: string,
) {
  const e = principalMemberEnvelopes;
  return sql<string>`coalesce(
    encode(
      sha256(
        convert_to(
          (
            select string_agg(ordered_envelopes.entry, '')
            from (
              select concat(
                octet_length(${e.userId}::text), ':', ${e.userId}::text, ',',
                octet_length(${e.userDeviceStateHash}), ':', ${e.userDeviceStateHash}, ',',
                octet_length(${e.userKeyEpoch}::text), ':', ${e.userKeyEpoch}::text, ',',
                octet_length(${e.memberKeyFingerprint}), ':', ${e.memberKeyFingerprint}, ',',
                octet_length(${e.kemCipherText}), ':', ${e.kemCipherText}, ',',
                octet_length(${e.wrappedKey}), ':', ${e.wrappedKey}, ';'
              ) as entry
              from ${e}
              where ${e.principalType} = ${principalType}
                and ${e.principalId} = ${principalId}
                and ${e.stateHash} = ${stateHash}
              order by ${e.userId} asc
            ) ordered_envelopes
          ),
          'UTF8'
        )
      ),
      'hex'
    ),
    'empty'
  )`;
}

export function payloadCiphertextMatchSql(
  cached: CachedPrincipalPolicyArtifacts,
) {
  return cached.payloadSha256 !== null
    ? sql<boolean>`encode(sha256(convert_to(${principalStatePayloads.ciphertext}, 'UTF8')), 'hex') = ${cached.payloadSha256}`
    : sql<boolean>`false`;
}

export function getCachedPrincipalPolicyArtifacts(
  principalType: ManagedRecipientPrincipalType,
  principalId: string,
  stateHash: string,
): CachedPrincipalPolicyArtifacts | undefined {
  return artifactsByState.get(
    artifactsCacheKey(principalType, principalId, stateHash),
  );
}

export function rememberPrincipalPolicyArtifacts(
  principalType: ManagedRecipientPrincipalType,
  principalId: string,
  stateHash: string,
  artifacts: {
    readonly payload: StoredPrincipalStatePayload | null;
    readonly memberEnvelopes: readonly PrincipalStateMemberEnvelope[];
  },
): void {
  const payloadCiphertext = artifacts.payload?.ciphertext ?? null;
  const payloadBytes = (payloadCiphertext?.length ?? 0) * 2;
  const envelopeBytes = artifacts.memberEnvelopes.reduce(
    (sum, e) =>
      sum +
      (e.userId.length +
        e.userDeviceStateHash.length +
        e.memberKeyFingerprint.length +
        e.kemCipherText.length +
        e.wrappedKey.length) *
        2 +
      128,
    0,
  );
  const envelopesSha256 = computeMemberEnvelopesDigest(
    artifacts.memberEnvelopes,
  );
  const payloadSha256 = payloadCiphertext ? sha256Hex(payloadCiphertext) : null;
  const digestBytes =
    (envelopesSha256.length + (payloadSha256?.length ?? 0)) * 2;
  // `ByteBudgetCache.set` additionally charges UTF-16 key length and Map overhead.
  artifactsByState.set(
    artifactsCacheKey(principalType, principalId, stateHash),
    {
      envelopesSha256,
      memberEnvelopes: artifacts.memberEnvelopes.map((e) => ({ ...e })),
      payloadCiphertext,
      payloadSha256,
    },
    payloadBytes + envelopeBytes + digestBytes + 128,
  );
}

export function clearPrincipalPolicyArtifactsCache(): void {
  artifactsByState.clear();
}

export function evictPrincipalPolicyArtifacts(
  principalType: ManagedRecipientPrincipalType,
  principalId: string,
  stateHash: string,
): void {
  artifactsByState.delete(
    artifactsCacheKey(principalType, principalId, stateHash),
  );
}

export interface CachedArtifactCheckInput {
  readonly envelopesDigest: string | null | undefined;
  readonly payloadRow:
    | {
        readonly ciphertext: string | null;
        readonly createdAt: Date | null | undefined;
        readonly payloadMatched: boolean;
      }
    | undefined;
}

export function resolveCachedArtifactCheckResult(
  principalType: ManagedRecipientPrincipalType,
  principalId: string,
  stateHash: string,
  cached: CachedPrincipalPolicyArtifacts,
  check: CachedArtifactCheckInput,
): {
  payload: StoredPrincipalStatePayload | null;
  memberEnvelopes: PrincipalStateMemberEnvelope[];
} | null {
  if (check.envelopesDigest !== cached.envelopesSha256) return null;
  const { payloadRow } = check;
  if (!payloadRow) {
    return {
      payload: null,
      memberEnvelopes: cached.memberEnvelopes.map((e) => ({ ...e })),
    };
  }
  const ciphertext =
    payloadRow.payloadMatched && payloadRow.ciphertext === null
      ? cached.payloadCiphertext
      : payloadRow.ciphertext;
  if (ciphertext === null || !payloadRow.createdAt) return null;
  const result = {
    payload: {
      principalType,
      principalId,
      stateHash,
      ciphertext,
      createdAt: payloadRow.createdAt,
    },
    memberEnvelopes: cached.memberEnvelopes.map((e) => ({ ...e })),
  };
  if (ciphertext !== cached.payloadCiphertext) {
    rememberPrincipalPolicyArtifacts(
      principalType,
      principalId,
      stateHash,
      result,
    );
  }
  return result;
}
