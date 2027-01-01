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
  principalStateKeyWhere,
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
const emptyEntryTailColumns = {
  containerGrants: sql<
    typeof principalStates.$inferSelect.containerGrants
  >`null`,
  userId: sql<string>`null`,
  role: sql<PrincipalProjectionRole>`null`,
  identityBundleFingerprint: sql<string>`null`,
};
const emptyArtifactRowColumns = {
  ...emptyState,
  ...emptyArtifacts,
  ...emptyEntryTailColumns,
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
  const member = principalMembershipProjection;
  return executor
    .select({
      kind: sql<RowKind>`'state'`,
      ...principalStateSelect,
      ...emptyArtifacts,
      containerGrants: principalStates.containerGrants,
      userId: emptyEntryTailColumns.userId,
      role: emptyEntryTailColumns.role,
      identityBundleFingerprint:
        emptyEntryTailColumns.identityBundleFingerprint,
    })
    .from(principalStates)
    .where(scope)
    .unionAll(
      executor
        .select({
          kind: sql<RowKind>`'member'`,
          ...emptyArtifactRowColumns,
          principalType: member.principalType,
          principalId: member.principalId,
          stateHash: member.stateHash,
          createdAt: member.createdAt,
          userId: member.userId,
          role: member.role,
          identityBundleFingerprint: member.identityBundleFingerprint,
        })
        .from(principalStates)
        .innerJoin(
          member,
          and(
            eq(member.principalType, principalStates.principalType),
            eq(member.principalId, principalStates.principalId),
            eq(member.stateHash, principalStates.stateHash),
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
  const { principalType, principalId } = input;
  query
    .unionAll(
      executor
        .select({
          kind: sql<RowKind>`'payload'`,
          ...emptyArtifactRowColumns,
          ciphertext: payload.ciphertext,
          createdAt: payload.createdAt,
        })
        .from(payload)
        .where(
          principalStateKeyWhere(
            payload,
            principalType,
            principalId,
            artifactRead.stateHash,
          ),
        ),
    )
    .unionAll(
      executor
        .select({
          kind: sql<RowKind>`'envelope'`,
          ...emptyArtifactRowColumns,
          userDeviceStateHash: envelope.userDeviceStateHash,
          userKeyEpoch: envelope.userKeyEpoch,
          memberKeyFingerprint: envelope.memberKeyFingerprint,
          kemCipherText: envelope.kemCipherText,
          wrappedKey: envelope.wrappedKey,
          createdAt: envelope.createdAt,
          userId: envelope.userId,
        })
        .from(envelope)
        .where(
          principalStateKeyWhere(
            envelope,
            principalType,
            principalId,
            artifactRead.stateHash,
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
  const { principalType, principalId } = input;
  query
    .unionAll(
      executor
        .select({
          kind: sql<RowKind>`'payload'`,
          ...emptyArtifactRowColumns,
          ciphertext: sql<
            string | null
          >`case when ${payloadMatch} then null else ${payload.ciphertext} end`,
          payloadMatched: payloadMatch,
          createdAt: payload.createdAt,
        })
        .from(payload)
        .where(
          principalStateKeyWhere(
            payload,
            principalType,
            principalId,
            stateHash,
          ),
        ),
    )
    .unionAll(
      executor
        .select({
          kind: sql<RowKind>`'envelopes_digest'`,
          ...emptyArtifactRowColumns,
          wrappedKey: memberEnvelopesDigestSql(
            principalType,
            principalId,
            stateHash,
          ),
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
