import { expect, test } from "bun:test";
import { createTestExecSql } from "@tearleads/test-utils";
import { countingExecSql } from "../../../test/helpers/data/statementCounting";
import { KeyingCheckpointRepository } from "../../data/persistence/keyingCheckpoints/keyingCheckpointRepository";
import type { LocallyAcknowledgedAccessManifestHead } from "../../data/persistence/keyingCheckpoints/locallyAcknowledgedCheckpointPersistence";
import { principalGrantRetirements } from "../../data/sqlite/schema/principalGrantRetirementSchema";
import { getClientSQLitePersistenceRuntime } from "../../data/sqlite/sqlitePersistenceRuntime";
import {
  type ExecSql,
  runSerializedSqlMutation,
} from "../../data/sqlite/sqlSchema";
import { seedRegistrationAccessHeads } from "./registrationAccessHeadPersistence";

async function seedHeads(
  execSql: ExecSql,
  heads: readonly LocallyAcknowledgedAccessManifestHead[],
) {
  return runSerializedSqlMutation(execSql, async (lockedExecSql) => {
    const { result } = await getClientSQLitePersistenceRuntime(
      lockedExecSql,
    ).guardedTransaction(
      () =>
        seedRegistrationAccessHeads({
          execSql: lockedExecSql,
          heads,
          organizationId,
        }),
      () => true,
    );
    if (!result) throw new Error("Expected registration transaction to commit");
    return result;
  });
}

const organizationId = "registration-organization";
const genesis: LocallyAcknowledgedAccessManifestHead = {
  checkpoint: {
    epoch: 1,
    manifestHash: "1".repeat(64),
    objectId: "existing-container",
    objectKind: "container",
    organizationId,
  },
  previousManifestHash: null,
};
const sibling: LocallyAcknowledgedAccessManifestHead = {
  ...genesis,
  checkpoint: { ...genesis.checkpoint, objectId: "missing-sibling" },
};

const cases = [
  {
    name: "repeated access head",
    heads: [genesis, genesis],
    code: "equivocation",
    message: "Registration repeats an access head",
  },
  {
    name: "non-genesis epoch",
    heads: [{ ...genesis, checkpoint: { ...genesis.checkpoint, epoch: 2 } }],
    code: "invalid_shape",
    message: "Registration must acknowledge this organization's genesis heads",
  },
  {
    name: "genesis with a predecessor",
    heads: [{ ...genesis, previousManifestHash: "f".repeat(64) }],
    code: "invalid_shape",
    message: "Registration must acknowledge this organization's genesis heads",
  },
  {
    name: "foreign organization",
    heads: [
      {
        ...genesis,
        checkpoint: { ...genesis.checkpoint, organizationId: "foreign-org" },
      },
    ],
    code: "invalid_shape",
    message: "Registration must acknowledge this organization's genesis heads",
  },
];

test.each(cases)(
  "registration rejects $name before seeding any sibling",
  async ({ heads, code, message }) => {
    const { close, execSql } = await createTestExecSql(
      "registration-head-guard",
    );
    try {
      await new KeyingCheckpointRepository(
        execSql,
      ).advanceLocallyAcknowledgedAccessManifestHeadsAtomically({
        heads: [genesis],
      });
      for (const epoch of [2, 3]) {
        await new KeyingCheckpointRepository(
          execSql,
        ).advanceLocallyAcknowledgedAccessManifestHeadsAtomically({
          heads: [
            {
              checkpoint: {
                ...genesis.checkpoint,
                epoch,
                manifestHash: String(epoch).repeat(64),
              },
              previousManifestHash: String(epoch - 1).repeat(64),
            },
          ],
        });
      }
      // Retained heads bypass ordinary advancement, including its duplicate
      // and predecessor checks. The registration guards must still run.
      const canSeed = await seedHeads(execSql, [genesis]);
      expect(canSeed("container", genesis.checkpoint.objectId)).toBe(false);
      expect(canSeed("container", sibling.checkpoint.objectId)).toBe(true);
      const before = await execSql("SELECT * FROM access_manifest_checkpoints");
      expect(before).toMatchObject([
        { epoch: 3, manifest_hash: "3".repeat(64) },
      ]);

      const error = await seedHeads(execSql, [sibling, ...heads]).then(
        () => null,
        (cause: unknown) => cause,
      );
      expect(error).toMatchObject({
        name: "KeyingVerificationError",
        code,
        message,
      });
      expect(
        await execSql("SELECT * FROM access_manifest_checkpoints"),
      ).toEqual(before);
    } finally {
      close();
    }
  },
);

const head = (
  objectKind: "container" | "document",
  index: number,
): LocallyAcknowledgedAccessManifestHead => ({
  checkpoint: {
    epoch: 1,
    manifestHash: String(index).repeat(64),
    objectId: `${objectKind}-${index}`,
    objectKind,
    organizationId,
  },
  previousManifestHash: null,
});

test("registration seeds any number of heads in a fixed number of statements", async () => {
  const counts: number[] = [];
  for (const [containers, documents] of [
    [1, 1],
    [6, 2],
  ] as const) {
    const sqlite = await createTestExecSql("registration-head-budget");
    try {
      const counted = countingExecSql(sqlite.execSql);
      // Warm the table ensures so they are not counted.
      await seedHeads(counted.execSql, []);
      const heads = [
        ...Array.from({ length: containers }, (_, i) => head("container", i)),
        ...Array.from({ length: documents }, (_, i) => head("document", i)),
      ];
      counts.push(await counted.count(() => seedHeads(counted.execSql, heads)));
      expect(
        await sqlite.execSql(
          "SELECT object_id FROM access_manifest_checkpoints ORDER BY object_id",
        ),
      ).toEqual(
        heads
          .map(({ checkpoint }) => ({ object_id: checkpoint.objectId }))
          .sort((a, b) => (a.object_id < b.object_id ? -1 : 1)),
      );
    } finally {
      sqlite.close();
    }
  }
  // The guarded transaction and two nested ones, then one retirement read
  // and one pin read per object kind here and again in the advance, and its
  // upsert. The per-head walk read twice per container and once per
  // document, so the larger batch took 24.
  expect(counts).toEqual([13, 13]);
});

test("set reads keep the per-head order of registration guards", async () => {
  const { close, execSql } = await createTestExecSql("registration-head-order");
  try {
    await seedHeads(execSql, []);
    await getClientSQLitePersistenceRuntime(execSql)
      .db.insert(principalGrantRetirements)
      .values({
        organizationId,
        containerId: "container-1",
        principalId: "group-1",
        policyStateHash: "a".repeat(64),
      })
      .run();
    const retired = head("container", 1);
    const foreign = {
      ...genesis,
      checkpoint: { ...genesis.checkpoint, organizationId: "foreign-org" },
    };
    await expect(
      seedHeads(execSql, [head("container", 0), retired, foreign]),
    ).rejects.toThrow(
      "Container container-1 was retired during principal rotation",
    );
    await expect(
      seedHeads(execSql, [head("container", 0), foreign, retired]),
    ).rejects.toThrow(
      "Registration must acknowledge this organization's genesis heads",
    );
    expect(await execSql("SELECT * FROM access_manifest_checkpoints")).toEqual(
      [],
    );
  } finally {
    close();
  }
});
