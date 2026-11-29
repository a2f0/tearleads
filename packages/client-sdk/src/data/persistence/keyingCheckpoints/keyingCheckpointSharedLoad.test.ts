import { expect, test } from "bun:test";
import type {
  PrincipalPolicyCheckpoint,
  VerifiedPrincipalPolicy,
  VerifiedPrincipalPolicySelection,
} from "@tearleads/crypto";
import { createTestExecSql } from "@tearleads/test-utils";
import { principalPolicyCheckpoints } from "../../sqlite/schema";
import { keyingCheckpointTables } from "../../sqlite/schema/keyingCheckpointSchema";
import { principalPolicyTables } from "../../sqlite/schema/principalPolicySchema";
import {
  type ClientSQLiteTransactionScope,
  getClientSQLitePersistenceRuntime,
} from "../../sqlite/sqlitePersistenceRuntime";
import {
  createExecSql,
  type ExecSql,
  ensureSqlTables,
} from "../../sqlite/sqlSchema";
import { validatePrincipalPolicyCheckpointAdvances } from "./keyingCheckpointAdvancePersistence";
import {
  type LoadedPrincipalPolicyCheckpoints,
  loadPrincipalPolicyCheckpointRows,
  loadPrincipalPolicyCheckpointSet,
  principalPolicyKey,
} from "./keyingCheckpointPersistence";
import { KeyingCheckpointRepository } from "./keyingCheckpointRepository";
import { validatePrincipalAuthorizationCheckpoints } from "./principalAuthorizationCheckpoints";

type PrincipalType = PrincipalPolicyCheckpoint["principalType"];

function hash(seed: string): string {
  return seed.padEnd(64, "0").slice(0, 64);
}

/** A verified policy double at `version`, retaining every earlier state. */
function policyDouble(
  principalType: PrincipalType,
  principalId: string,
  version = 1,
) {
  const retainedHistory = Array.from({ length: version }, (_, index) => ({
    state: {
      principalId,
      principalType,
      stateHash: hash(`${principalId}-${index + 1}`),
      version: index + 1,
    },
  }));
  const stateHash = hash(`${principalId}-${version}`);
  return {
    checkpoint: { principalId, principalType, stateHash, version },
    history: retainedHistory,
    principalId,
    principalType,
    retainedHistory,
    state: retainedHistory.at(-1)?.state,
    stateHash,
    version,
  } as unknown as VerifiedPrincipalPolicy & VerifiedPrincipalPolicySelection;
}

async function checkpointDatabase(name: string) {
  const sqlite = await createTestExecSql(name);
  const reads: { sql: string; bind: Parameters<ExecSql>[1] }[] = [];
  const execSql = createExecSql({
    async exec({ sql, bind, rowMode }) {
      if (
        sql.startsWith("select ") &&
        sql.includes('from "principal_policy_checkpoints"')
      )
        reads.push({ sql, bind });
      return {
        rows: await sqlite.execSql(
          sql,
          bind,
          rowMode ? { rowMode } : undefined,
        ),
      };
    },
  });
  await ensureSqlTables(sqlite.execSql, [
    ...principalPolicyTables,
    ...keyingCheckpointTables,
  ]);
  const { db } = getClientSQLitePersistenceRuntime(sqlite.execSql);
  const pin = (
    principalType: PrincipalType,
    principalId: string,
    row: { version: number | null; stateHash: string | null },
  ) =>
    db
      .insert(principalPolicyCheckpoints)
      .values({ principalType, principalId, organizationId: "org-1", ...row })
      .run();
  return { ...sqlite, db, execSql, pin, reads };
}

test("a keying batch reads its policy pins once, across principal types, by primary key", async () => {
  const f = await checkpointDatabase("keying-checkpoint-shared-load");
  try {
    const group = policyDouble("group", "group-1");
    const organization = policyDouble("organization", "org-1");
    const batch = {
      access: [],
      authorizationPolicies: [organization, group],
      policies: [group],
    };
    const repository = new KeyingCheckpointRepository(f.execSql);
    await repository.advanceKeyingCheckpointsAtomically({
      ...batch,
      organizationId: "org-1",
    });
    f.reads.length = 0;
    await repository.validateKeyingCheckpointsAtomically(batch);
    // Was three: the advance validator's group read, then the authorization
    // validator's organization and group reads.
    expect(f.reads).toHaveLength(1);
    f.reads.length = 0;
    await repository.advanceKeyingCheckpointsAtomically({
      ...batch,
      organizationId: "org-1",
    });
    expect(f.reads).toHaveLength(1);

    const [read] = f.reads;
    if (!read) throw new Error("Missing production checkpoint read");
    const plan = await f.execSql(`EXPLAIN QUERY PLAN ${read.sql}`, read.bind);
    const details = plan.map((row) => String(Reflect.get(row, "detail")));
    const searches = details.filter((detail) => detail.startsWith("SEARCH "));
    expect(searches).toHaveLength(2);
    for (const search of searches)
      expect(search).toContain(
        "USING INDEX sqlite_autoindex_principal_policy_checkpoints_1 (principal_type=? AND principal_id=?)",
      );
    expect(details.some((detail) => detail.startsWith("SCAN "))).toBe(false);
  } finally {
    f.close();
  }
});

test("a shared load keeps each validator's own guard-failure order", async () => {
  const f = await checkpointDatabase("keying-checkpoint-shared-order");
  try {
    const repository = new KeyingCheckpointRepository(f.execSql);
    // The advance validator's principal is pinned ahead of its candidate; a
    // half-written pin belongs only to the authorization validator's.
    await f.pin("group", "group-1", { version: 2, stateHash: hash("ahead") });
    await f.pin("organization", "org-1", { version: 1, stateHash: null });
    const stale = policyDouble("group", "group-1");
    const organization = policyDouble("organization", "org-1");
    await expect(
      repository.validateKeyingCheckpointsAtomically({
        access: [],
        authorizationPolicies: [organization],
        policies: [stale],
      }),
    ).rejects.toMatchObject({ code: "rollback" });
    await expect(
      repository.validateKeyingCheckpointsAtomically({
        access: [],
        authorizationPolicies: [organization],
        policies: [],
      }),
    ).rejects.toMatchObject({
      code: "invalid_shape",
      message: "principal policy checkpoint is malformed",
    });
    // A half-written pin of the advance validator's own principal fails
    // before the authorization validator compares anything.
    await expect(
      repository.validateKeyingCheckpointsAtomically({
        access: [],
        authorizationPolicies: [stale],
        policies: [organization],
      }),
    ).rejects.toMatchObject({ code: "invalid_shape" });
  } finally {
    f.close();
  }
});

test("a set past the bind budget falls back to one statement per type and loads the same rows", async () => {
  const f = await checkpointDatabase("keying-checkpoint-shared-fallback");
  try {
    const identities = [
      ...Array.from({ length: 600 }, (_, index) => ({
        principalType: "group" as const,
        principalId: `group-${index}`,
      })),
      ...Array.from({ length: 500 }, (_, index) => ({
        principalType: "organization" as const,
        principalId: `organization-${index}`,
      })),
    ];
    for (const identity of [identities[0], identities[599], identities[1099]])
      if (identity)
        await f.pin(identity.principalType, identity.principalId, {
          version: 1,
          stateHash: hash(identity.principalId),
        });
    const db = getClientSQLitePersistenceRuntime(f.execSql).db;
    const pinned = (rows: ReadonlyMap<string, unknown>) =>
      [...rows.entries()].sort(([left], [right]) => (left < right ? -1 : 1));
    // 1,102 binds across both types exceeds the 999 budget.
    const split = await loadPrincipalPolicyCheckpointRows(db, identities);
    expect(f.reads).toHaveLength(2);
    expect(split.size).toBe(3);
    f.reads.length = 0;
    // 997 ids and one bind per type fill one statement exactly.
    const fitting = [...identities.slice(0, 600), ...identities.slice(703)];
    const combined = await loadPrincipalPolicyCheckpointRows(db, fitting);
    expect(f.reads).toHaveLength(1);
    expect(f.reads[0]?.bind).toHaveLength(999);
    expect(pinned(combined)).toEqual(pinned(split));
    expect(
      combined.get(
        principalPolicyKey({
          principalType: "organization",
          principalId: "organization-499",
        }),
      ),
    ).toEqual({
      principalType: "organization",
      principalId: "organization-499",
      version: 1,
      stateHash: hash("organization-499"),
    });
  } finally {
    f.close();
  }
});

test("a validator refuses a policy that its shared load did not read", async () => {
  const f = await checkpointDatabase("keying-checkpoint-partial-load");
  try {
    // The organization is pinned ahead of its candidate. A load that left it
    // out would otherwise present it as unpinned and pass its rollback.
    await f.pin("organization", "org-1", {
      version: 2,
      stateHash: hash("ahead"),
    });
    const group = policyDouble("group", "group-1");
    const organization = policyDouble("organization", "org-1");
    const policies = [group, organization];
    const runtime = getClientSQLitePersistenceRuntime(f.execSql);
    const validated = (
      loadedFor: typeof policies,
      validate: (
        tx: ClientSQLiteTransactionScope,
        loaded: LoadedPrincipalPolicyCheckpoints,
      ) => Promise<unknown>,
    ) =>
      runtime.transaction(
        async (tx) =>
          validate(tx, await loadPrincipalPolicyCheckpointSet(tx, loadedFor)),
        { behavior: "immediate" },
      );
    const notLoaded =
      "Principal policy checkpoint of organization org-1 was not loaded";
    await expect(
      validated([group], (tx, loaded) =>
        validatePrincipalPolicyCheckpointAdvances(tx, policies, loaded),
      ),
    ).rejects.toThrow(notLoaded);
    await expect(
      validated([group], (tx, loaded) =>
        validatePrincipalAuthorizationCheckpoints(tx, policies, loaded),
      ),
    ).rejects.toThrow(notLoaded);
    // A load that covers both still compares the pin.
    await expect(
      validated(policies, (tx, loaded) =>
        validatePrincipalPolicyCheckpointAdvances(tx, policies, loaded),
      ),
    ).rejects.toMatchObject({ code: "rollback" });
    await expect(
      validated(policies, (tx, loaded) =>
        validatePrincipalAuthorizationCheckpoints(tx, policies, loaded),
      ),
    ).rejects.toMatchObject({ code: "missing_dependency" });
  } finally {
    f.close();
  }
});
