import { expect, test } from "bun:test";
import {
  generateKemSeedAndKeyPair,
  generateSigningSeedAndKeyPair,
} from "@tearleads/crypto";
import { createTestExecSql } from "@tearleads/test-utils";
import type { ExecSql } from "../../data/sqlite/sqlSchema";
import {
  createSqliteUserDeviceChainCheckpointStore,
  loadUserDeviceEnrollment,
  saveUserDeviceEnrollment,
} from "../../data/trustedUserIdentity";
import { readBackupDatabase, restoreBackupDatabase } from "./backupDatabase";

const scope = {
  identityTrustDomain: "https://api.example.test",
  userId: "22222222-2222-4222-8222-222222222222",
};

async function enroll(execSql: ExecSql, deviceId: string) {
  await saveUserDeviceEnrollment(
    execSql,
    scope,
    {
      status: "enrolled",
      deviceId,
      signingKeyPair: generateSigningSeedAndKeyPair(),
      encapsulationKeyPair: generateKemSeedAndKeyPair(),
      keyEpochSecrets: [crypto.getRandomValues(new Uint8Array(32))],
      checkpoint: {
        userId: scope.userId,
        version: 1,
        stateHash: "a".repeat(64),
      },
    },
    () => {},
  );
}

test("a backup never carries this install's device keys or peer chain checkpoints", async () => {
  const source = await createTestExecSql("device-local-export");
  try {
    await enroll(source.execSql, crypto.randomUUID());
    const checkpoints = createSqliteUserDeviceChainCheckpointStore(
      () => source.execSql,
    );
    await checkpoints.save({
      identityTrustDomain: scope.identityTrustDomain,
      rootRecoveryKeyFingerprint: "r".repeat(64),
      rootSigningKeyFingerprint: "s".repeat(64),
      stateHash: "b".repeat(64),
      userId: crypto.randomUUID(),
      version: 3,
    });
    await source.execSql("CREATE TABLE notes (id TEXT PRIMARY KEY)");
    await source.execSql("INSERT INTO notes (id) VALUES ('kept')");

    const backup = await readBackupDatabase({ execSql: source.execSql });
    const names = backup.tables.map((table) => table.name);
    expect(names).toContain("notes");
    expect(names).not.toContain("user_device_enrollments");
    expect(names).not.toContain("user_device_chain_checkpoints");
    expect(backup.tableNames.has("user_device_enrollments")).toBe(false);
    expect(backup.tableNames.has("user_device_chain_checkpoints")).toBe(false);
    expect(JSON.stringify(backup)).not.toContain("signing_private_key");
  } finally {
    source.close();
  }
});

test("a restore keeps this install's device keys and takes none from a backup", async () => {
  const source = await createTestExecSql("device-local-restore-source");
  const target = await createTestExecSql("device-local-restore-target");
  try {
    const mine = crypto.randomUUID();
    await enroll(target.execSql, mine);
    await source.execSql("CREATE TABLE notes (id TEXT PRIMARY KEY)");
    await source.execSql("INSERT INTO notes (id) VALUES ('restored')");
    const backup = await readBackupDatabase({ execSql: source.execSql });
    await restoreBackupDatabase({ execSql: target.execSql, ...backup });

    expect(await target.execSql("SELECT id FROM notes")).toEqual([
      { id: "restored" },
    ]);
    expect(
      (await loadUserDeviceEnrollment(target.execSql, scope))?.deviceId,
    ).toBe(mine);

    // A backup that names the table with a complete, valid row, as a file
    // from another install or a tampered one could: the restore succeeds and
    // takes nothing from it.
    const other = await createTestExecSql("device-local-restore-other");
    try {
      await enroll(other.execSql, crypto.randomUUID());
      const [definition] = await other.execSql(
        "SELECT sql AS ddl FROM sqlite_master WHERE name = 'user_device_enrollments'",
      );
      const { ddl } = definition ?? {};
      const [stored] = await other.execSql(
        "SELECT * FROM user_device_enrollments",
      );
      if (!stored) throw new Error("missing enrollment row");
      const row = Object.fromEntries(
        Object.entries(stored).map(([column, value]) => [
          column,
          typeof value === "string" || typeof value === "number" ? value : null,
        ]),
      );
      await restoreBackupDatabase({
        execSql: target.execSql,
        indexes: backup.indexes,
        tables: [
          ...backup.tables,
          {
            columns: Object.keys(row),
            name: "user_device_enrollments",
            rows: [row],
            sql: String(ddl ?? ""),
          },
        ],
      });
    } finally {
      other.close();
    }
    expect(
      (await loadUserDeviceEnrollment(target.execSql, scope))?.deviceId,
    ).toBe(mine);

    // Peer device-chain checkpoints also survive backup restores without
    // regressing, even when a backup archive carries an older checkpoint row.
    const peerUserId = crypto.randomUUID();
    const peerCheckpointScope = {
      identityTrustDomain: scope.identityTrustDomain,
      rootRecoveryKeyFingerprint: "r".repeat(64),
      rootSigningKeyFingerprint: "s".repeat(64),
      userId: peerUserId,
    };
    const targetCheckpoints = createSqliteUserDeviceChainCheckpointStore(
      () => target.execSql,
    );
    await targetCheckpoints.save({
      ...peerCheckpointScope,
      stateHash: "c".repeat(64),
      version: 4,
    });
    const staleOther = await createTestExecSql(
      "device-local-restore-stale-checkpoint",
    );
    try {
      const staleCheckpoints = createSqliteUserDeviceChainCheckpointStore(
        () => staleOther.execSql,
      );
      await staleCheckpoints.save({
        ...peerCheckpointScope,
        stateHash: "1".repeat(64),
        version: 1,
      });
      const [cpDef] = await staleOther.execSql(
        "SELECT sql AS ddl FROM sqlite_master WHERE name = 'user_device_chain_checkpoints'",
      );
      const { ddl: checkpointDdl } = cpDef ?? {};
      const [cpRow] = await staleOther.execSql(
        "SELECT * FROM user_device_chain_checkpoints",
      );
      if (!cpRow) throw new Error("missing checkpoint row");
      const staleRow = Object.fromEntries(
        Object.entries(cpRow).map(([column, value]) => [
          column,
          typeof value === "string" || typeof value === "number" ? value : null,
        ]),
      );
      await restoreBackupDatabase({
        execSql: target.execSql,
        indexes: backup.indexes,
        tables: [
          ...backup.tables,
          {
            columns: Object.keys(staleRow),
            name: "user_device_chain_checkpoints",
            rows: [staleRow],
            sql: String(checkpointDdl ?? ""),
          },
        ],
      });
    } finally {
      staleOther.close();
    }
    expect(await targetCheckpoints.load(peerCheckpointScope)).toEqual({
      stateHash: "c".repeat(64),
      userId: peerUserId,
      version: 4,
    });
  } finally {
    source.close();
    target.close();
  }
});
