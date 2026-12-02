import { expect, test } from "bun:test";
import { createNativeTestExecSql } from "@tearleads/test-utils";
import {
  createBackupPayload,
  restoreBackupPayload,
} from "../../../test/helpers/workflows/localBackupTestHelper";
import { unexpectedSecurityIncidents } from "../../../test/helpers/workflows/unexpectedSecurityIncidents";
import type { BlobStore } from "../../data/blobs/blobContracts";
import { clientSQLiteSchema } from "../../data/sqlite/schema";
import {
  defineSqlTableSchema,
  type ExecSql,
  migrateLocalSchema,
} from "../../data/sqlite/sqlSchema";
import { clearRemoteSyncState } from "../sync";

const blobStore: BlobStore = {
  deleteBytes: async () => {},
  readBytes: async () => null,
  openByteSource: async () => null,
  writeByteSource: async () => {},
  writeBytes: async () => {},
};

// Records this build's ledger before creating its tables, as a table ensure
// does, so a restore reads the backup as current rather than pre-ledger.
async function initialize(execSql: ExecSql) {
  await migrateLocalSchema(execSql);
  for (const table of Object.values(clientSQLiteSchema))
    await execSql(defineSqlTableSchema(table).createSql);
}

async function pin(
  execSql: ExecSql,
  groupId: string,
  owner: string,
  version: number,
) {
  await execSql(
    "INSERT INTO principal_policy_checkpoints VALUES (?, ?, ?, ?, ?, ?)",
    ["group", groupId, owner, version, "a".repeat(64), "2026-09-28"],
  );
}

for (const checkpointTable of ["absent", "empty"] as const) {
  test(`restore retains current policy ownership and permits recovery (backup table=${checkpointTable})`, async () => {
    const source = createNativeTestExecSql();
    const target = createNativeTestExecSql();
    try {
      await initialize(source.execSql);
      await initialize(target.execSql);
      await pin(target.execSql, "current-only", "org", 2);
      if (checkpointTable === "absent")
        await source.execSql("DROP TABLE principal_policy_checkpoints");
      const payload = await createBackupPayload({
        blobStore,
        execSql: source.execSql,
        databaseId: null,
        signingFingerprint: null,
      });
      await restoreBackupPayload({
        blobStore,
        execSql: target.execSql,
        payload,
        securityIncidents: unexpectedSecurityIncidents,
      });
      expect(
        await target.execSql(
          "SELECT principal_type, principal_id, organization_id FROM principal_policy_checkpoints",
        ),
      ).toEqual([
        {
          principal_type: "group",
          principal_id: "current-only",
          organization_id: "org",
        },
      ]);
      await clearRemoteSyncState(target.execSql, { organizationId: "org" });
      expect(
        await target.execSql(
          "SELECT principal_id, version FROM principal_policy_checkpoints",
        ),
      ).toEqual([{ principal_id: "current-only", version: 2 }]);
    } finally {
      source.close();
      target.close();
    }
  });
}

test("restore merges backup-only policy owners with live checkpoint owners", async () => {
  const source = createNativeTestExecSql();
  const target = createNativeTestExecSql();
  try {
    await initialize(source.execSql);
    await initialize(target.execSql);
    await pin(source.execSql, "backup-only", "backup-org", 1);
    await pin(source.execSql, "overlap", "org", 1);
    await pin(target.execSql, "overlap", "org", 3);
    await pin(target.execSql, "current-only", "org", 2);
    const payload = await createBackupPayload({
      blobStore,
      execSql: source.execSql,
      databaseId: null,
      signingFingerprint: null,
    });
    await restoreBackupPayload({
      blobStore,
      execSql: target.execSql,
      payload,
      securityIncidents: unexpectedSecurityIncidents,
    });
    expect(
      await target.execSql(
        "SELECT principal_id, organization_id FROM principal_policy_checkpoints ORDER BY principal_id",
      ),
    ).toEqual([
      { principal_id: "backup-only", organization_id: "backup-org" },
      { principal_id: "current-only", organization_id: "org" },
      { principal_id: "overlap", organization_id: "org" },
    ]);
    await clearRemoteSyncState(target.execSql, { organizationId: "org" });
    expect(
      await target.execSql(
        "SELECT version FROM principal_policy_checkpoints WHERE principal_id = 'overlap'",
      ),
    ).toEqual([{ version: 3 }]);
  } finally {
    source.close();
    target.close();
  }
});

test("conflicting policy ownership refuses restore before replacing the live database", async () => {
  const source = createNativeTestExecSql();
  const target = createNativeTestExecSql();
  try {
    await initialize(source.execSql);
    await initialize(target.execSql);
    await pin(source.execSql, "group", "other-org", 1);
    await pin(target.execSql, "group", "org", 2);
    const payload = await createBackupPayload({
      blobStore,
      execSql: source.execSql,
      databaseId: null,
      signingFingerprint: null,
    });
    await expect(
      restoreBackupPayload({
        blobStore,
        execSql: target.execSql,
        payload,
        securityIncidents: unexpectedSecurityIncidents,
      }),
    ).rejects.toThrow(
      "Backup conflicts with principal policy organization ownership",
    );
    expect(
      await target.execSql(
        "SELECT organization_id, version FROM principal_policy_checkpoints",
      ),
    ).toEqual([{ organization_id: "org", version: 2 }]);
  } finally {
    source.close();
    target.close();
  }
});

test("a backup checkpoint table without owners refuses restore", async () => {
  const source = createNativeTestExecSql();
  const target = createNativeTestExecSql();
  try {
    await initialize(source.execSql);
    await initialize(target.execSql);
    await pin(target.execSql, "current", "org", 2);
    // The pre-merge shape kept ownership in another table.
    await source.execSql("DROP TABLE principal_policy_checkpoints");
    await source.execSql(`CREATE TABLE principal_policy_checkpoints (
      principal_type TEXT NOT NULL, principal_id TEXT NOT NULL,
      version INTEGER NOT NULL, state_hash TEXT NOT NULL,
      updated_at TEXT NOT NULL, PRIMARY KEY (principal_type, principal_id)
    )`);
    await source.execSql(
      "INSERT INTO principal_policy_checkpoints VALUES (?, ?, ?, ?, ?)",
      ["group", "unowned", 1, "a".repeat(64), "2026-09-28"],
    );
    const payload = await createBackupPayload({
      blobStore,
      execSql: source.execSql,
      databaseId: null,
      signingFingerprint: null,
    });
    await expect(
      restoreBackupPayload({
        blobStore,
        execSql: target.execSql,
        payload,
        securityIncidents: unexpectedSecurityIncidents,
      }),
    ).rejects.toThrow(
      "Principal policy checkpoint backup is missing the organization_id column",
    );
    expect(
      await target.execSql(
        "SELECT principal_id FROM principal_policy_checkpoints",
      ),
    ).toEqual([{ principal_id: "current" }]);
  } finally {
    source.close();
    target.close();
  }
});
