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
import {
  type CachedPrincipalPolicyArtifacts,
  evictPrincipalPolicyArtifacts,
  getCachedPrincipalPolicyArtifacts,
  memberEnvelopesDigestSql,
  payloadCiphertextMatchSql,
  rememberPrincipalPolicyArtifacts,
  resolveCachedArtifactCheckResult,
} from "./principalPolicyArtifactsCache";
import type { StoredPrincipalStatePayload } from "./principalStateRecords";

async function readPrincipalPolicyArtifactRows(
  principalType: ManagedRecipientPrincipalType,
  principalId: string,
  stateHash: string,
  executor: DatabaseSession,
) {
  const emptyText = sql<string | null>`null`;
  const emptyNumber = sql<number | null>`null::bigint`;
  return executor
    .select({
      kind: sql<"payload" | "envelope">`'payload'`,
      ciphertext: sql<string | null>`${principalStatePayloads.ciphertext}`,
      createdAt: principalStatePayloads.createdAt,
      userId: emptyText,
      userDeviceStateHash: emptyText,
      userKeyEpoch: emptyNumber,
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
          userDeviceStateHash: sql<
            string | null
          >`${principalMemberEnvelopes.userDeviceStateHash}`,
          userKeyEpoch: sql<
            number | null
          >`${principalMemberEnvelopes.userKeyEpoch}`,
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
      const {
        userId,
        userDeviceStateHash,
        userKeyEpoch,
        memberKeyFingerprint,
        kemCipherText,
        wrappedKey,
      } = row;
      if (
        userId === null ||
        userDeviceStateHash === null ||
        userKeyEpoch === null ||
        memberKeyFingerprint === null ||
        kemCipherText === null ||
        wrappedKey === null
      )
        throw new Error("Stored principal member envelope is invalid");
      memberEnvelopes.push({
        userId,
        userDeviceStateHash,
        userKeyEpoch: Number(userKeyEpoch),
        memberKeyFingerprint,
        kemCipherText,
        wrappedKey,
      });
    }
  }
  memberEnvelopes.sort((a, b) => compareCanonicalStrings(a.userId, b.userId));
  return { payload, memberEnvelopes };
}
