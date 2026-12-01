import type { DatabaseSession } from "@tearleads/api-shared/postgres";
import {
  principalMemberEnvelopes,
  principalMembershipProjection,
  principalStatePayloads,
  principalStates,
} from "@tearleads/api-shared/schema";
import {
  compareCanonicalStrings,
  type ManagedRecipientPrincipalType,
  type PrincipalProjectionRole,
} from "@tearleads/crypto";
import { and, eq, type GetColumnData, type SQL, sql } from "drizzle-orm";
import {
  type CachedPrincipalPolicyArtifacts,
  evictPrincipalPolicyArtifacts,
  getCachedPrincipalPolicyArtifacts,
  getPrincipalPolicyArtifactsForState,
  memberEnvelopesDigestSql,
  type PrincipalPolicyArtifactRead,
  principalPolicyArtifactsFromRows,
  rememberPrincipalPolicyArtifacts,
} from "./principalPolicyArtifacts";
import {
  principalStateSelect,
  readStoredPrincipalContainerGrants,
  type StoredPrincipalStateChainEntry,
  toStoredPrincipalState,
  toStoredProjectionMember,
} from "./principalStateRecords";

// The kind discriminator determines which columns are populated. Preserve the
// state branch's column decoders (notably dates and JSON) in the compound read.
const emptyState: {
  [K in keyof typeof principalStateSelect]: SQL<
    GetColumnData<(typeof principalStateSelect)[K]>
  >;
} = {
  principalType: sql`null`,
  principalId: sql`null`,
  version: sql`null`,
  prevStateHash: sql`null`,
  keyEpoch: sql`null`,
  encapsulationPublicKey: sql`null`,
  keyFingerprint: sql`null`,
  membershipMode: sql`null`,
  membershipRoot: sql`null`,
  memberEnvelopesRoot: sql`null`,
  projectionRoot: sql`null`,
  grantRoot: sql`null`,
  payloadCiphertextHash: sql`null`,
  memberCount: sql`null`,
  grantCount: sql`null`,
  externalAuthority: sql`null`,
  signedAt: sql`null`,
  signerUserId: sql`null`,
  signerUserKeyFingerprint: sql`null`,
  signature: sql`null`,
  stateHash: sql`null`,
  createdAt: sql`null`,
};

const emptyArtifacts = {
  ciphertext: sql<string | null>`null`,
  memberKeyFingerprint: sql<string | null>`null`,
  kemCipherText: sql<string | null>`null`,
  wrappedKey: sql<string | null>`null`,
};
type RowKind = "state" | "member" | "payload" | "envelope" | "envelopes_digest";

interface EntryScope {
  readonly principalType: ManagedRecipientPrincipalType;
  readonly principalId: string;
  readonly version: number;
}

function buildEntryRead(executor: DatabaseSession, input: EntryScope) {
  const scope = and(
    eq(principalStates.principalType, input.principalType),
    eq(principalStates.principalId, input.principalId),
    eq(principalStates.version, input.version),
  );
  return executor
    .select({
      kind: sql<RowKind>`'state'`,
      ...principalStateSelect,
      ...emptyArtifacts,
      containerGrants: principalStates.containerGrants,
      userId: sql<string>`null`,
      role: sql<PrincipalProjectionRole>`null`,
      identityBundleFingerprint: sql<string>`null`,
    })
    .from(principalStates)
    .where(scope)
    .unionAll(
      executor
        .select({
          kind: sql<RowKind>`'member'`,
          ...emptyState,
          ...emptyArtifacts,
          principalType: principalMembershipProjection.principalType,
          principalId: principalMembershipProjection.principalId,
          stateHash: principalMembershipProjection.stateHash,
          createdAt: principalMembershipProjection.createdAt,
          containerGrants: sql<
            typeof principalStates.$inferSelect.containerGrants
          >`null`,
          userId: principalMembershipProjection.userId,
          role: principalMembershipProjection.role,
          identityBundleFingerprint:
            principalMembershipProjection.identityBundleFingerprint,
        })
        .from(principalStates)
        .innerJoin(
          principalMembershipProjection,
          and(
            eq(
              principalMembershipProjection.principalType,
              principalStates.principalType,
            ),
            eq(
              principalMembershipProjection.principalId,
              principalStates.principalId,
            ),
            eq(
              principalMembershipProjection.stateHash,
              principalStates.stateHash,
            ),
          ),
        )
        .where(scope),
    );
}

function appendArtifactReads(
  query: ReturnType<typeof buildEntryRead>,
  executor: DatabaseSession,
  input: EntryScope,
  artifactRead: PrincipalPolicyArtifactRead,
) {
  const payload = principalStatePayloads;
  const envelope = principalMemberEnvelopes;
  query
    .unionAll(
      executor
        .select({
          kind: sql<RowKind>`'payload'`,
          ...emptyState,
          ...emptyArtifacts,
          ciphertext: payload.ciphertext,
          createdAt: payload.createdAt,
          containerGrants: sql<
            typeof principalStates.$inferSelect.containerGrants
          >`null`,
          userId: sql<string>`null`,
          role: sql<PrincipalProjectionRole>`null`,
          identityBundleFingerprint: sql<string>`null`,
        })
        .from(payload)
        .where(
          and(
            eq(payload.principalType, input.principalType),
            eq(payload.principalId, input.principalId),
            eq(payload.stateHash, artifactRead.stateHash),
          ),
        ),
    )
    .unionAll(
      executor
        .select({
          kind: sql<RowKind>`'envelope'`,
          ...emptyState,
          ...emptyArtifacts,
          memberKeyFingerprint: envelope.memberKeyFingerprint,
          kemCipherText: envelope.kemCipherText,
          wrappedKey: envelope.wrappedKey,
          createdAt: envelope.createdAt,
          containerGrants: sql<
            typeof principalStates.$inferSelect.containerGrants
          >`null`,
          userId: envelope.userId,
          role: sql<PrincipalProjectionRole>`null`,
          identityBundleFingerprint: sql<string>`null`,
        })
        .from(envelope)
        .where(
          and(
            eq(envelope.principalType, input.principalType),
            eq(envelope.principalId, input.principalId),
            eq(envelope.stateHash, artifactRead.stateHash),
          ),
        ),
    );
}

function appendCachedArtifactCheckReads(
  query: ReturnType<typeof buildEntryRead>,
  executor: DatabaseSession,
  input: EntryScope,
  stateHash: string,
  cached: CachedPrincipalPolicyArtifacts,
) {
  const payload = principalStatePayloads;
  const payloadMatch =
    cached.payloadSha256 !== null
      ? sql<boolean>`encode(sha256(convert_to(${payload.ciphertext}, 'UTF8')), 'hex') = ${cached.payloadSha256}`
      : sql<boolean>`false`;
  query
    .unionAll(
      executor
        .select({
          kind: sql<RowKind>`'payload'`,
          ...emptyState,
          ...emptyArtifacts,
          ciphertext: sql<
            string | null
          >`case when ${payloadMatch} then null else ${payload.ciphertext} end`,
          memberKeyFingerprint: sql<
            string | null
          >`case when ${payloadMatch} then 'matched' else null end`,
          createdAt: payload.createdAt,
          containerGrants: sql<
            typeof principalStates.$inferSelect.containerGrants
          >`null`,
          userId: sql<string>`null`,
          role: sql<PrincipalProjectionRole>`null`,
          identityBundleFingerprint: sql<string>`null`,
        })
        .from(payload)
        .where(
          and(
            eq(payload.principalType, input.principalType),
            eq(payload.principalId, input.principalId),
            eq(payload.stateHash, stateHash),
          ),
        ),
    )
    .unionAll(
      executor
        .select({
          kind: sql<RowKind>`'envelopes_digest'`,
          ...emptyState,
          ...emptyArtifacts,
          wrappedKey: memberEnvelopesDigestSql(
            input.principalType,
            input.principalId,
            stateHash,
          ),
          containerGrants: sql<
            typeof principalStates.$inferSelect.containerGrants
          >`null`,
          userId: sql<string>`null`,
          role: sql<PrincipalProjectionRole>`null`,
          identityBundleFingerprint: sql<string>`null`,
        })
        .from(sql`(select 1) as single_row`),
    );
}

function resolveCachedEntryArtifacts(
  input: EntryScope,
  stateHash: string,
  cached: CachedPrincipalPolicyArtifacts,
  rows: Awaited<ReturnType<typeof buildEntryRead>>,
) {
  const digestRow = rows.find((row) => row.kind === "envelopes_digest");
  if (digestRow?.wrappedKey !== cached.envelopesSha256) return null;
  const payloadRow = rows.find((row) => row.kind === "payload");
  const matched =
    payloadRow?.memberKeyFingerprint === "matched" &&
    payloadRow.ciphertext === null;
  const ciphertext = payloadRow
    ? matched
      ? cached.payloadCiphertext
      : payloadRow.ciphertext
    : null;
  if (payloadRow && ciphertext === null) return null;
  const resolved = {
    payload:
      payloadRow && ciphertext !== null
        ? {
            principalType: input.principalType,
            principalId: input.principalId,
            stateHash,
            ciphertext,
            createdAt: payloadRow.createdAt,
          }
        : null,
    memberEnvelopes: cached.memberEnvelopes.map((e) => ({ ...e })),
  };
  if (ciphertext !== cached.payloadCiphertext) {
    rememberPrincipalPolicyArtifacts(
      input.principalType,
      input.principalId,
      stateHash,
      resolved,
    );
  }
  return resolved;
}

/** Single-version only: large pages keep the cheaper two-query join plan. */
export async function readPrincipalHistoryEntryRows(
  executor: DatabaseSession,
  input: EntryScope,
  artifactRead?: PrincipalPolicyArtifactRead,
): Promise<StoredPrincipalStateChainEntry[]> {
  const cached = artifactRead
    ? getCachedPrincipalPolicyArtifacts(
        input.principalType,
        input.principalId,
        artifactRead.stateHash,
      )
    : undefined;
  const query = buildEntryRead(executor, input);
  if (artifactRead) {
    if (cached) {
      appendCachedArtifactCheckReads(
        query,
        executor,
        input,
        artifactRead.stateHash,
        cached,
      );
    } else {
      appendArtifactReads(query, executor, input, artifactRead);
    }
  }
  const rows = await query;
  if (artifactRead) {
    if (cached) {
      const hit = resolveCachedEntryArtifacts(
        input,
        artifactRead.stateHash,
        cached,
        rows,
      );
      if (!hit) {
        evictPrincipalPolicyArtifacts(
          input.principalType,
          input.principalId,
          artifactRead.stateHash,
        );
      }
      artifactRead.artifacts =
        hit ??
        (await getPrincipalPolicyArtifactsForState(
          input.principalType,
          input.principalId,
          artifactRead.stateHash,
          executor,
        ));
    } else {
      const resolved = principalPolicyArtifactsFromRows(
        input.principalType,
        input.principalId,
        artifactRead.stateHash,
        rows.flatMap((row) =>
          row.kind === "payload" || row.kind === "envelope"
            ? [{ ...row, kind: row.kind }]
            : [],
        ),
      );
      rememberPrincipalPolicyArtifacts(
        input.principalType,
        input.principalId,
        artifactRead.stateHash,
        resolved,
      );
      artifactRead.artifacts = resolved;
    }
  }
  const state = rows.find((row) => row.kind === "state");
  if (!state) return [];
  return [
    {
      state: toStoredPrincipalState(state),
      grants: readStoredPrincipalContainerGrants(state.containerGrants),
      projection: rows
        .filter((row) => row.kind === "member")
        .map(toStoredProjectionMember)
        .sort((a, b) => compareCanonicalStrings(a.userId, b.userId)),
    },
  ];
}
