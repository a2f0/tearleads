import { expect, test } from "bun:test";
import {
  generateKemSeedAndKeyPair,
  generateSigningSeedAndKeyPair,
} from "@tearleads/crypto";
import { createTestExecSql } from "@tearleads/test-utils";
import type { ExecSql } from "../../data/sqlite/sqlSchema";
import {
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

test("a backup never carries this install's device keys", async () => {
  const source = await createTestExecSql("device-local-export");
  try {
    await enroll(source.execSql, crypto.randomUUID());
    await source.execSql("CREATE TABLE notes (id TEXT PRIMARY KEY)");
    await source.execSql("INSERT INTO notes (id) VALUES ('kept')");

    const backup = await readBackupDatabase({ execSql: source.execSql });
    const names = backup.tables.map((table) => table.name);
    expect(names).toContain("notes");
    expect(names).not.toContain("user_device_enrollments");
    expect(backup.tableNames.has("user_device_enrollments")).toBe(false);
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
  } finally {
    source.close();
    target.close();
  }
});
