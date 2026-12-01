import { Buffer } from "node:buffer";
import type { DatabaseSession } from "@tearleads/api-shared/postgres";
import {
  principalMemberEnvelopes,
  principalStatePayloads,
} from "@tearleads/api-shared/schema";
import type {
  ManagedRecipientPrincipalType,
  PrincipalStateMemberEnvelope,
} from "@tearleads/crypto";
import { compareCanonicalStrings } from "@tearleads/crypto";
import { and, eq, sql } from "drizzle-orm";
import { ByteBudgetCache } from "../../../utils/byteBudgetCache";
import { sha256Hex } from "../../../utils/sha256";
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

async function readPrincipalPolicyArtifactRows(
  principalType: ManagedRecipientPrincipalType,
  principalId: string,
  stateHash: string,
  executor: DatabaseSession,
) {
  const emptyText = sql<string | null>`null`;
  return executor
    .select({
      kind: sql<"payload" | "envelope">`'payload'`,
      ciphertext: sql<string | null>`${principalStatePayloads.ciphertext}`,
      createdAt: principalStatePayloads.createdAt,
      userId: emptyText,
      memberKeyFingerprint: emptyText,
      kemCipherText: emptyText,
      wrappedKey: emptyText,
    })
    .from(principalStatePayloads)
    .where(
      and(
        eq(principalStatePayloads.principalType, principalType),
        eq(principalStatePayloads.principalId, principalId),
        eq(principalStatePayloads.stateHash, stateHash),
      ),
    )
    .unionAll(
      executor
        .select({
          kind: sql<"payload" | "envelope">`'envelope'`,
          ciphertext: emptyText,
          createdAt: principalMemberEnvelopes.createdAt,
          userId: sql<string | null>`${principalMemberEnvelopes.userId}`,
          memberKeyFingerprint: sql<
            string | null
          >`${principalMemberEnvelopes.memberKeyFingerprint}`,
          kemCipherText: sql<
            string | null
          >`${principalMemberEnvelopes.kemCipherText}`,
          wrappedKey: sql<
            string | null
          >`${principalMemberEnvelopes.wrappedKey}`,
        })
        .from(principalMemberEnvelopes)
        .where(
          and(
            eq(principalMemberEnvelopes.principalType, principalType),
            eq(principalMemberEnvelopes.principalId, principalId),
            eq(principalMemberEnvelopes.stateHash, stateHash),
          ),
        ),
    );
}

export function payloadCiphertextMatchSql(
  cached: CachedPrincipalPolicyArtifacts,
) {
  return cached.payloadSha256 !== null
    ? sql<boolean>`encode(sha256(convert_to(${principalStatePayloads.ciphertext}, 'UTF8')), 'hex') = ${cached.payloadSha256}`
    : sql<boolean>`false`;
}

async function readCachedArtifactCheckRows(
  principalType: ManagedRecipientPrincipalType,
  principalId: string,
  stateHash: string,
  cached: CachedPrincipalPolicyArtifacts,
  executor: DatabaseSession,
) {
  const payloadMatch = payloadCiphertextMatchSql(cached);
  return executor
    .select({
      kind: sql<"payload" | "envelopes_digest">`'payload'`,
      ciphertext: sql<
        string | null
      >`case when ${payloadMatch} then null else ${principalStatePayloads.ciphertext} end`,
      payloadMatched: payloadMatch,
      createdAt: principalStatePayloads.createdAt,
      envelopesDigest: sql<string | null>`null`,
    })
    .from(principalStatePayloads)
    .where(
      and(
        eq(principalStatePayloads.principalType, principalType),
        eq(principalStatePayloads.principalId, principalId),
        eq(principalStatePayloads.stateHash, stateHash),
      ),
    )
    .unionAll(
      executor
        .select({
          kind: sql<"payload" | "envelopes_digest">`'envelopes_digest'`,
          ciphertext: sql<string | null>`null`,
          payloadMatched: sql<boolean>`false`,
          createdAt: sql<Date>`null`,
          envelopesDigest: memberEnvelopesDigestSql(
            principalType,
            principalId,
            stateHash,
          ),
        })
        .from(sql`(select 1) as single_row`),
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

/** Read both current artifacts without repeating the payload for every member. */
export async function getPrincipalPolicyArtifactsForState(
  principalType: ManagedRecipientPrincipalType,
  principalId: string,
  stateHash: string,
  executor: DatabaseSession,
): Promise<{
  payload: StoredPrincipalStatePayload | null;
  memberEnvelopes: PrincipalStateMemberEnvelope[];
}> {
  const cached = getCachedPrincipalPolicyArtifacts(
    principalType,
    principalId,
    stateHash,
  );
  if (cached) {
    const checkRows = await readCachedArtifactCheckRows(
      principalType,
      principalId,
      stateHash,
      cached,
      executor,
    );
    const hit = resolveCachedArtifactCheckResult(
      principalType,
      principalId,
      stateHash,
      cached,
      {
        envelopesDigest: checkRows.find((r) => r.kind === "envelopes_digest")
          ?.envelopesDigest,
        payloadRow: checkRows.find((r) => r.kind === "payload"),
      },
    );
    if (hit) return hit;
    evictPrincipalPolicyArtifacts(principalType, principalId, stateHash);
  }
  const rows = await readPrincipalPolicyArtifactRows(
    principalType,
    principalId,
    stateHash,
    executor,
  );
  const resolved = principalPolicyArtifactsFromRows(
    principalType,
    principalId,
    stateHash,
    rows,
  );
  rememberPrincipalPolicyArtifacts(
    principalType,
    principalId,
    stateHash,
    resolved,
  );
  return resolved;
}

/** Operation-local handoff, never retained across verification calls. */
export interface PrincipalPolicyArtifactRead {
  readonly stateHash: string;
  artifacts?: {
    payload: StoredPrincipalStatePayload | null;
    memberEnvelopes: PrincipalStateMemberEnvelope[];
  };
}

type ArtifactRow = Awaited<
  ReturnType<typeof readPrincipalPolicyArtifactRows>
>[number];

export function principalPolicyArtifactsFromRows(
  principalType: ManagedRecipientPrincipalType,
  principalId: string,
  stateHash: string,
  rows: readonly ArtifactRow[],
) {
  let payload: StoredPrincipalStatePayload | null = null;
  const memberEnvelopes: PrincipalStateMemberEnvelope[] = [];
  for (const row of rows) {
    if (row.kind === "payload") {
      const { ciphertext, createdAt } = row;
      if (ciphertext === null)
        throw new Error("Stored principal payload is invalid");
      payload = {
        principalType,
        principalId,
        stateHash,
        ciphertext,
        createdAt,
      };
    } else {
      const { userId, memberKeyFingerprint, kemCipherText, wrappedKey } = row;
      if (
        userId === null ||
        memberKeyFingerprint === null ||
        kemCipherText === null ||
        wrappedKey === null
      )
        throw new Error("Stored principal member envelope is invalid");
      memberEnvelopes.push({
        userId,
        memberKeyFingerprint,
        kemCipherText,
        wrappedKey,
      });
    }
  }
  memberEnvelopes.sort((a, b) => compareCanonicalStrings(a.userId, b.userId));
  return { payload, memberEnvelopes };
}
