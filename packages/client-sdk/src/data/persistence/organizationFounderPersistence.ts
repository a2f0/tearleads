import {
  KeyingVerificationError,
  type PrincipalPolicyAuthorization,
  parseArtifactSigner,
} from "@tearleads/crypto";
import { eq } from "drizzle-orm";
import { principalPolicyEvidenceEntries } from "../principalContracts/principalPolicyEvidence";
import { createExecSqlTableReadCache } from "../sqlite/readCache/execSqlTableReadCache";
import { keyingCheckpointTables } from "../sqlite/schema/keyingCheckpointSchema";
import { organizationFounders } from "../sqlite/schema/organizationFounderSchema";
import { getClientSQLitePersistenceRuntime } from "../sqlite/sqlitePersistenceRuntime";
import { type ExecSql, ensureSqlTables } from "../sqlite/sqlSchema";

const organizationFounderCache = createExecSqlTableReadCache<
  typeof organizationFounders.$inferSelect
>("organization_founders", 128);

function assertSameFounder(
  stored: typeof organizationFounders.$inferSelect,
  founder: typeof organizationFounders.$inferInsert,
): void {
  if (
    stored.userId !== founder.userId ||
    stored.signingKeyFingerprint !== founder.signingKeyFingerprint ||
    stored.genesisStateHash !== founder.genesisStateHash
  )
    throw new KeyingVerificationError(
      "equivocation",
      "Organization founder conflicts with its durable genesis binding",
    );
}

export async function loadOrganizationFounder(
  execSql: ExecSql,
  organizationId: string,
): Promise<typeof organizationFounders.$inferSelect | null> {
  await ensureSqlTables(execSql, keyingCheckpointTables);
  const cached = organizationFounderCache.get(execSql, organizationId);
  if (cached.hit) return { ...cached.value };
  const runtime = getClientSQLitePersistenceRuntime(execSql);
  const [stored] = await runtime.db
    .select()
    .from(organizationFounders)
    .where(eq(organizationFounders.organizationId, organizationId))
    .limit(1);
  if (stored) {
    organizationFounderCache.set(execSql, cached.epoch, organizationId, {
      ...stored,
    });
  }
  return stored ?? null;
}

/** Pin verified genesis, never a later administrator or a folder's creator. */
export async function rememberOrganizationFounder(input: {
  readonly execSql: ExecSql;
  /** The founder's canonical root signing key fingerprint when genesis is device-signed. */
  readonly founderSigningKeyFingerprint?: string | undefined;
  readonly organization: PrincipalPolicyAuthorization;
}): Promise<void> {
  const genesis = principalPolicyEvidenceEntries(input.organization).find(
    ({ state }) => state.version === 1,
  )?.state;
  if (
    genesis?.principalType !== "organization" ||
    genesis.prevStateHash !== null
  )
    throw new KeyingVerificationError(
      "missing_dependency",
      "Organization founder requires verified genesis",
    );
  const isDeviceSigned =
    parseArtifactSigner(genesis.signerDeviceId).kind === "device";
  if (isDeviceSigned && !input.founderSigningKeyFingerprint) {
    throw new KeyingVerificationError(
      "missing_dependency",
      "Device-signed organization founder requires the founder's root signing fingerprint",
    );
  }
  const founder = {
    organizationId: genesis.principalId,
    userId: genesis.signerUserId,
    signingKeyFingerprint:
      input.founderSigningKeyFingerprint ?? genesis.signerUserKeyFingerprint,
    genesisStateHash: genesis.stateHash,
  };
  const held = await loadOrganizationFounder(
    input.execSql,
    founder.organizationId,
  );
  if (held) {
    assertSameFounder(held, founder);
    return;
  }
  const runtime = getClientSQLitePersistenceRuntime(input.execSql);
  await runtime.transaction(
    async (tx) => {
      const [stored] = await tx
        .select()
        .from(organizationFounders)
        .where(eq(organizationFounders.organizationId, founder.organizationId))
        .limit(1);
      if (stored) {
        assertSameFounder(stored, founder);
        return;
      }
      await tx
        .insert(organizationFounders)
        .values(founder)
        .onConflictDoNothing()
        .run();
    },
    { behavior: "immediate" },
  );
}
