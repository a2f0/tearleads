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
import { and, eq, type GetColumnData, or, type SQL, sql } from "drizzle-orm";
import {
  getPrincipalPolicyArtifactsForState,
  type PrincipalPolicyArtifactRead,
  principalPolicyArtifactsFromRows,
} from "./principalPolicyArtifacts";
import {
  type CachedPrincipalPolicyArtifacts,
  evictPrincipalPolicyArtifacts,
  getCachedPrincipalPolicyArtifacts,
  memberEnvelopesDigestSql,
  payloadCiphertextMatchSql,
  rememberPrincipalPolicyArtifacts,
  resolveCachedArtifactCheckResult,
} from "./principalPolicyArtifactsCache";
import {
  principalStateReferenceKey,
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
  signerDeviceId: sql`null`,
  signerUserKeyFingerprint: sql`null`,
  signature: sql`null`,
  stateHash: sql`null`,
  createdAt: sql`null`,
};

const emptyArtifacts = {
  ciphertext: sql<string | null>`null`,
  payloadMatched: sql<boolean>`false`,
  userDeviceStateHash: sql<string | null>`null`,
  userKeyEpoch: sql<number | null>`null::bigint`,
  memberKeyFingerprint: sql<string | null>`null`,
  kemCipherText: sql<string | null>`null`,
  wrappedKey: sql<string | null>`null`,
};
type RowKind = "state" | "member" | "payload" | "envelope" | "envelopes_digest";

// Bound SQL parameter counts.
const ENTRY_BATCH_SIZE = 100;

export interface EntryScope {
  readonly principalType: ManagedRecipientPrincipalType;
  readonly principalId: string;
  readonly version: number;
}

function entryFilter(input: EntryScope) {
  return and(
    eq(principalStates.principalType, input.principalType),
    eq(principalStates.principalId, input.principalId),
    eq(principalStates.version, input.version),
  );
}

function buildEntryRead(executor: DatabaseSession, scope: SQL | undefined) {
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
          userDeviceStateHash: envelope.userDeviceStateHash,
          userKeyEpoch: envelope.userKeyEpoch,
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
  const payloadMatch = payloadCiphertextMatchSql(cached);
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
          payloadMatched: payloadMatch,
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
  return resolveCachedArtifactCheckResult(
    input.principalType,
    input.principalId,
    stateHash,
    cached,
    {
      envelopesDigest: rows.find((row) => row.kind === "envelopes_digest")
        ?.wrappedKey,
      payloadRow: rows.find((row) => row.kind === "payload"),
    },
  );
}

/** An entry's key, and its parsing, which refuses a malformed row. */
interface EntryRead {
  readonly key: EntryScope;
  readonly parse: () => StoredPrincipalStateChainEntry;
}

function entryReads(
  rows: Awaited<ReturnType<typeof buildEntryRead>>,
): EntryRead[] {
  const members = Map.groupBy(
    rows.filter((row) => row.kind === "member"),
    principalStateReferenceKey,
  );
  return rows
    .filter((row) => row.kind === "state")
    .map((state) => ({
      key: state,
      parse: () => ({
        state: toStoredPrincipalState(state),
        grants: readStoredPrincipalContainerGrants(state.containerGrants),
        projection: (members.get(principalStateReferenceKey(state)) ?? [])
          .map(toStoredProjectionMember)
          .sort((a, b) => compareCanonicalStrings(a.userId, b.userId)),
      }),
    }));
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
  const query = buildEntryRead(executor, entryFilter(input));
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
  return entryReads(rows).map(({ parse }) => parse());
}

/**
 * Read these exact entries, of any principals, in one statement for each 100
 * keys. Rows are unverified, a missing entry is absent from the result, and a
 * malformed one is refused only when its own caller parses it.
 */
export async function readPrincipalHistoryEntryBatch(
  executor: DatabaseSession,
  keys: readonly EntryScope[],
): Promise<EntryRead[]> {
  const entries: EntryRead[] = [];
  for (let start = 0; start < keys.length; start += ENTRY_BATCH_SIZE) {
    const batch = keys.slice(start, start + ENTRY_BATCH_SIZE);
    entries.push(
      ...entryReads(
        await buildEntryRead(executor, or(...batch.map(entryFilter))),
      ),
    );
  }
  return entries;
}
