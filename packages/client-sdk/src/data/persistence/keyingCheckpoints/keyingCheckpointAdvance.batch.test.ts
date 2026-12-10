import { expect, test } from "bun:test";
import type {
  AnyVerifiedAccessManifest,
  VerifiedPrincipalPolicy,
} from "@tearleads/crypto";
import { createTestExecSql } from "@tearleads/test-utils";
import type { ServedAccessManifestBundleWireResponse } from "@tearleads/validators/util";
import { asc } from "drizzle-orm";
import { principalPolicyCheckpoints } from "../../sqlite/schema";
import {
  accessManifestCheckpoints,
  keyingCheckpointTables,
} from "../../sqlite/schema/keyingCheckpointSchema";
import { principalGrantRetirements } from "../../sqlite/schema/principalGrantRetirementSchema";
import { principalPolicyTables } from "../../sqlite/schema/principalPolicySchema";
import {
  verifiedAccessManifestBundles,
  verifiedManifestBundleTables,
} from "../../sqlite/schema/verifiedManifestBundleSchema";
import { getClientSQLitePersistenceRuntime } from "../../sqlite/sqlitePersistenceRuntime";
import { createExecSql, ensureSqlTables } from "../../sqlite/sqlSchema";
import type { VerifiedManifestBundle } from "../verifiedManifestBundlePersistence";
import { KeyingCheckpointRepository } from "./keyingCheckpointRepository";

function hash(seed: string): string {
  return Buffer.from(seed).toString("hex").padEnd(64, "0").slice(0, 64);
}

function manifest(objectId: string, epoch = 1): AnyVerifiedAccessManifest {
  const manifestHash = hash(`${objectId}-${epoch}`);
  return {
    checkpoint: {
      epoch,
      manifestHash,
      objectId,
      objectKind: "container",
      organizationId: "org-1",
    },
    manifest: { previousManifestHash: null },
    manifestHash,
  } as unknown as AnyVerifiedAccessManifest;
}

/** `principalId`'s policy at `version`, whose history holds every version. */
function policy(principalId: string, version = 1): VerifiedPrincipalPolicy {
  const stateAt = (at: number) => ({
    principalId,
    principalType: "group",
    stateHash: hash(`${principalId}-state${at === 1 ? "" : `-${at}`}`),
    version: at,
  });
  const state = stateAt(version);
  return {
    checkpoint: state,
    history: Array.from({ length: version }, (_, index) => ({
      state: stateAt(index + 1),
    })),
    principalId,
    principalType: "group",
    state,
    stateHash: state.stateHash,
    version,
  } as unknown as VerifiedPrincipalPolicy;
}

function bundle(objectId: string): VerifiedManifestBundle {
  const head = manifest(objectId);
  return {
    bundle: {
      manifestHash: head.manifestHash,
    } as unknown as ServedAccessManifestBundleWireResponse,
    checkpoint: head.checkpoint,
  };
}

async function checkpointDatabase() {
  const sqlite = await createTestExecSql("keying-checkpoint-advance-batch");
  const counter = { statements: 0 };
  const execSql = createExecSql({
    async exec({ sql, bind, rowMode }) {
      counter.statements += 1;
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
    ...verifiedManifestBundleTables,
  ]);
  const { db } = getClientSQLitePersistenceRuntime(sqlite.execSql);
  return {
    ...sqlite,
    counter,
    db,
    /** A repository over the counted handle whose clock reads `at`. */
    repositoryAt: (at: string) =>
      new KeyingCheckpointRepository(execSql, () => new Date(at)),
    async advance(input: {
      readonly access: readonly AnyVerifiedAccessManifest[];
      readonly policies: readonly VerifiedPrincipalPolicy[];
      readonly bundles?: readonly VerifiedManifestBundle[];
    }) {
      await new KeyingCheckpointRepository(
        execSql,
      ).advanceKeyingCheckpointsAtomically({
        organizationId: "org-1",
        access: input.access.map((head) => ({ head, predecessors: [] })),
        policies: input.policies,
        verifiedBundles: input.bundles,
      });
      // Every table is ensured by the first advance; count a warm one.
      counter.statements = 0;
      await new KeyingCheckpointRepository(
        execSql,
      ).advanceKeyingCheckpointsAtomically({
        organizationId: "org-1",
        access: input.access.map((head) => ({ head, predecessors: [] })),
        policies: input.policies,
        verifiedBundles: input.bundles,
      });
      return counter.statements;
    },
    async snapshot() {
      return {
        access: await db
          .select()
          .from(accessManifestCheckpoints)
          .orderBy(asc(accessManifestCheckpoints.objectId)),
        policies: await db
          .select()
          .from(principalPolicyCheckpoints)
          .orderBy(asc(principalPolicyCheckpoints.principalId)),
        bundles: await db
          .select({
            manifestHash: verifiedAccessManifestBundles.manifestHash,
            objectId: verifiedAccessManifestBundles.objectId,
            epoch: verifiedAccessManifestBundles.epoch,
          })
          .from(verifiedAccessManifestBundles)
          .orderBy(asc(verifiedAccessManifestBundles.objectId)),
      };
    },
  };
}

const ids = (prefix: string, count: number) =>
  Array.from({ length: count }, (_, index) => `${prefix}-${index}`);

test("a checkpoint advance takes a constant number of statements at any batch size", async () => {
  const counts: number[] = [];
  for (const [accessCount, policyCount, bundleCount] of [
    [1, 1, 1],
    [4, 2, 4],
    [16, 4, 16],
  ] as const) {
    const database = await checkpointDatabase();
    try {
      const access = ids("container", accessCount).map((id) => manifest(id));
      const policies = ids("group", policyCount).map(policy);
      const bundles = ids("container", bundleCount).map(bundle);
      counts.push(await database.advance({ access, policies, bundles }));
      const stored = await database.snapshot();
      expect(
        stored.access.map(({ objectId, epoch, manifestHash }) => ({
          objectId,
          epoch,
          manifestHash,
        })),
      ).toEqual(
        access
          .map(({ checkpoint }) => ({
            objectId: checkpoint.objectId,
            epoch: checkpoint.epoch,
            manifestHash: checkpoint.manifestHash,
          }))
          .sort((a, b) => a.objectId.localeCompare(b.objectId)),
      );
      expect(stored.policies.map(({ principalId }) => principalId)).toEqual(
        ids("group", policyCount).sort(),
      );
      expect(
        stored.policies.map(({ organizationId }) => organizationId),
      ).toEqual(ids("group", policyCount).map(() => "org-1"));
      expect(stored.bundles).toHaveLength(bundleCount);
    } finally {
      database.close();
    }
  }
  // Repeat keeps every transactional guard and recency write, but rewrites
  // neither an identical access pin nor an identical policy pin (was 7), and
  // does not count rows when no bundle was added.
  expect(counts).toEqual([6, 6, 6]);
});

const T1 = "2026-12-01T00:00:00.000Z";
const T2 = "2026-12-02T00:00:00.000Z";

test("a repeated advance writes only the policy pins that changed", async () => {
  const database = await checkpointDatabase();
  try {
    const advance = (at: string, policies: VerifiedPrincipalPolicy[]) =>
      database.repositoryAt(at).advanceKeyingCheckpointsAtomically({
        organizationId: "org-1",
        access: [],
        policies,
      });
    const pins = async () =>
      (await database.snapshot()).policies.map(
        ({ principalId, version, updatedAt }) => [
          principalId,
          version,
          updatedAt,
        ],
      );
    await advance(T1, [policy("group-0"), policy("group-1")]);
    expect(await pins()).toEqual([
      ["group-0", 1, T1],
      ["group-1", 1, T1],
    ]);

    // Both pins already hold these heads: BEGIN, the pin read, COMMIT.
    database.counter.statements = 0;
    await advance(T2, [policy("group-0"), policy("group-1")]);
    expect(database.counter.statements).toBe(3);
    expect(await pins()).toEqual([
      ["group-0", 1, T1],
      ["group-1", 1, T1],
    ]);

    // One head advanced: its pin alone is written, in one more statement.
    database.counter.statements = 0;
    await advance(T2, [policy("group-0"), policy("group-1", 2)]);
    expect(database.counter.statements).toBe(4);
    expect(await pins()).toEqual([
      ["group-0", 1, T1],
      ["group-1", 2, T2],
    ]);
  } finally {
    database.close();
  }
});

test("a pin held under another owner is refused, not skipped", async () => {
  const database = await checkpointDatabase();
  try {
    const head = policy("group-0");
    // The same pin this advance carries, stored for another organization.
    await database.db
      .insert(principalPolicyCheckpoints)
      .values({
        principalType: "group",
        principalId: "group-0",
        organizationId: "org-2",
        version: head.version,
        stateHash: head.stateHash,
        updatedAt: T1,
      })
      .run();
    await expect(
      database.repositoryAt(T2).advanceKeyingCheckpointsAtomically({
        organizationId: "org-1",
        access: [{ head: manifest("container-0"), predecessors: [] }],
        policies: [head],
      }),
    ).rejects.toThrow(
      "principal policy cache is already owned by another organization",
    );
    const stored = await database.snapshot();
    // The refusal rolled the whole batch back.
    expect(stored.access).toEqual([]);
    expect(stored.policies).toMatchObject([
      { organizationId: "org-2", updatedAt: T1 },
    ]);
  } finally {
    database.close();
  }
});

test("set reads keep the per-row validation order", async () => {
  const database = await checkpointDatabase();
  try {
    await database.db
      .insert(principalGrantRetirements)
      .values({
        organizationId: "org-1",
        containerId: "retired",
        principalId: "group-0",
        policyStateHash: hash("retired"),
      })
      .run();
    const fresh = manifest("fresh");
    const retired = manifest("retired");
    await expect(
      database.advance({ access: [fresh, retired, fresh], policies: [] }),
    ).rejects.toThrow(
      "Container retired was retired during principal rotation",
    );
    await expect(
      database.advance({ access: [fresh, fresh, retired], policies: [] }),
    ).rejects.toThrow("projection declares multiple access checkpoint heads");
    await database.db
      .insert(principalPolicyCheckpoints)
      .values({
        principalType: "group",
        principalId: "group-1",
        organizationId: "org-2",
      })
      .run();
    await expect(
      database.advance({
        access: [fresh],
        policies: [policy("group-0"), policy("group-1"), policy("group-2")],
      }),
    ).rejects.toThrow(
      "principal policy cache is already owned by another organization",
    );
    const stored = await database.snapshot();
    expect(stored.access).toEqual([]);
    // Only the foreign owner's unpinned row remains.
    expect(stored.policies).toEqual([
      {
        principalType: "group",
        principalId: "group-1",
        organizationId: "org-2",
        version: null,
        stateHash: null,
        updatedAt: null,
      },
    ]);
  } finally {
    database.close();
  }
});
