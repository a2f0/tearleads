import {
  type CurrentPrincipalMemberEnvelopesResponse,
  isCurrentPrincipalMemberEnvelopesResponse,
} from "@tearleads/validators/response";
import { and, desc, eq, type SQL, sql } from "drizzle-orm";
import {
  type SQLiteColumn,
  type SQLiteTable,
  unionAll,
} from "drizzle-orm/sqlite-core";
import {
  principalCurrentFingerprintJson,
  principalStateFingerprintJson,
} from "../../sqlite/principalKeyFingerprintJson";
import { principalHistoryPrefixes } from "../../sqlite/schema/principalHistoryEvidenceSchema";
import { principalKeyEnvelopeArchive } from "../../sqlite/schema/principalHistoryRetentionSchema";
import { principalHistoryStages } from "../../sqlite/schema/principalHistoryStageSchema";
import { principalPolicyBundles } from "../../sqlite/schema/principalPolicySchema";
import type { ClientSQLiteDatabase } from "../../sqlite/sqlitePersistenceRuntime";

export interface PrincipalKeyEnvelopeCandidate {
  readonly currentState: {
    readonly principalType: "group" | "organization";
    readonly principalId: string;
    readonly stateHash: string;
    readonly keyFingerprint: string;
  };
  readonly currentMemberEnvelopes: CurrentPrincipalMemberEnvelopesResponse;
}

interface EnvelopeSource {
  /** The source's encoded member envelopes. */
  readonly envelopes: SQL<string>;
  /** The column whose greatest value marks the source's newest row. */
  readonly newest: SQLiteColumn;
  readonly table: SQLiteTable;
  /** Matches the fingerprint through the source's fingerprint index. */
  readonly where: SQL | undefined;
}

/**
 * One source's newest envelopes, tagged with the source's ordinal. SQLite
 * allows `ORDER BY` and `LIMIT` only on a whole compound, so the arm wraps its
 * ordered, limited read in a subquery.
 */
function candidateArm(
  db: ClientSQLiteDatabase,
  ordinal: number,
  source: EnvelopeSource,
) {
  const newest = db
    .select({ envelopes: source.envelopes.as("envelopes") })
    .from(source.table)
    .where(source.where)
    .orderBy(desc(source.newest))
    .limit(1)
    .as(`source_${ordinal}`);
  return db
    .select({
      ordinal: sql<number>`${sql.raw(String(ordinal))}`,
      envelopes: newest.envelopes,
    })
    .from(newest);
}

/**
 * One fingerprint's candidate read: a `UNION ALL` arm per source. Each arm
 * still searches its source's fingerprint index, which the plan test pins.
 */
export function principalKeyEnvelopeCandidateQuery(
  db: ClientSQLiteDatabase,
  fingerprint: string,
) {
  const bundle = (isCurrent: boolean): EnvelopeSource => ({
    envelopes: sql<string>`${principalPolicyBundles.currentMemberEnvelopesJson}`,
    newest: principalPolicyBundles.updatedAt,
    table: principalPolicyBundles,
    where: and(
      eq(
        principalStateFingerprintJson(principalPolicyBundles.currentStateJson),
        fingerprint,
      ),
      eq(principalPolicyBundles.isCurrent, isCurrent),
    ),
  });
  return unionAll(
    candidateArm(db, 0, {
      envelopes: sql<string>`${principalKeyEnvelopeArchive.envelopesJson}`,
      newest: principalKeyEnvelopeArchive.version,
      table: principalKeyEnvelopeArchive,
      where: eq(principalKeyEnvelopeArchive.keyFingerprint, fingerprint),
    }),
    // The newest current head and the newest retained bundle each offer one.
    candidateArm(db, 1, bundle(true)),
    candidateArm(db, 2, bundle(false)),
    candidateArm(db, 3, {
      envelopes: sql<string>`json_extract(${principalHistoryPrefixes.currentJson}, '$.currentMemberEnvelopes')`,
      newest: principalHistoryPrefixes.version,
      table: principalHistoryPrefixes,
      where: eq(
        principalCurrentFingerprintJson(principalHistoryPrefixes.currentJson),
        fingerprint,
      ),
    }),
    candidateArm(db, 4, {
      envelopes: sql<string>`json_extract(${principalHistoryStages.currentJson}, '$.currentMemberEnvelopes')`,
      newest: principalHistoryStages.afterVersion,
      table: principalHistoryStages,
      where: and(
        eq(
          principalCurrentFingerprintJson(principalHistoryStages.currentJson),
          fingerprint,
        ),
        eq(principalHistoryStages.complete, true),
      ),
    }),
  );
}

/**
 * Each source's newest envelopes per fingerprint, in one statement per
 * fingerprint; tables already ensured.
 */
export async function selectPrincipalKeyEnvelopeCandidates(
  db: ClientSQLiteDatabase,
  fingerprints: readonly string[],
): Promise<PrincipalKeyEnvelopeCandidate[]> {
  const candidates: PrincipalKeyEnvelopeCandidate[] = [];
  for (const fingerprint of new Set(fingerprints)) {
    const rows = await principalKeyEnvelopeCandidateQuery(db, fingerprint);
    // A compound select promises no row order, so the arms' ordinals give it.
    const encoded = rows
      .sort((left, right) => left.ordinal - right.ordinal)
      .map((row) => row.envelopes);
    candidates.push(...decodeEnvelopeCandidates(encoded, fingerprint));
  }
  return candidates;
}

/** Distinct, well-formed envelope sets; malformed JSON is skipped. */
function decodeEnvelopeCandidates(
  encoded: readonly string[],
  fingerprint: string,
): PrincipalKeyEnvelopeCandidate[] {
  const candidates: PrincipalKeyEnvelopeCandidate[] = [];
  for (const json of new Set(encoded)) {
    let envelopes: unknown;
    try {
      envelopes = JSON.parse(json);
    } catch {
      continue;
    }
    if (!isCurrentPrincipalMemberEnvelopesResponse(envelopes)) continue;
    candidates.push({
      currentState: {
        principalType: envelopes.principalType,
        principalId: envelopes.principalId,
        stateHash: envelopes.stateHash,
        keyFingerprint: fingerprint,
      },
      currentMemberEnvelopes: envelopes,
    });
  }
  return candidates;
}
