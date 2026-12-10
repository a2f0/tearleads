import { expect, test } from "bun:test";
import { createTestExecSql } from "@tearleads/test-utils";
import { createSqliteUserDeviceChainCheckpointStore } from "../../trustedUserIdentity/userDeviceChainCheckpointStore";
import { trustedUserIdentityPinTables } from "../schema/trustedUserIdentityPinSchema";
import { ensureSqlTables } from "../sqlSchema";
import { localSchemaMigrations } from "./localSchemaMigrations";
import { migrateLocalSchema } from "./migrateLocalSchema";

/** The checkpoint table as version 26 created it. */
const VERSION_26_CHECKPOINTS = `CREATE TABLE "user_device_chain_checkpoints" (
  "identity_trust_domain" TEXT NOT NULL,
  "user_id" TEXT NOT NULL,
  "root_signing_key_fingerprint" TEXT NOT NULL,
  "root_recovery_key_fingerprint" TEXT NOT NULL,
  "version" INTEGER NOT NULL,
  "state_hash" TEXT NOT NULL,
  "updated_at" TEXT NOT NULL,
  PRIMARY KEY ("identity_trust_domain", "user_id", "root_signing_key_fingerprint", "root_recovery_key_fingerprint")
)`;

const scope = {
  identityTrustDomain: "https://api.example.test",
  rootRecoveryKeyFingerprint: "r".repeat(64),
  rootSigningKeyFingerprint: "s".repeat(64),
  userId: "6f9d2c7e-52a1-4f0e-9a43-0c5f8f4f8d11",
};

async function version26Database(name: string) {
  const database = await createTestExecSql(name);
  await migrateLocalSchema(database.execSql, {
    migrations: localSchemaMigrations.slice(0, 25),
  });
  return database;
}

test("step 27 adds a null stored chain to each checkpoint and keeps the checkpoint", async () => {
  const { close, execSql } = await version26Database(
    "local-schema-device-chain-progress",
  );
  try {
    await execSql(VERSION_26_CHECKPOINTS);
    await execSql(
      `INSERT INTO user_device_chain_checkpoints VALUES (?, ?, ?, ?, 4, ?, '2026-12-01T00:00:00.000Z')`,
      [
        scope.identityTrustDomain,
        scope.userId,
        scope.rootSigningKeyFingerprint,
        scope.rootRecoveryKeyFingerprint,
        "c".repeat(64),
      ],
    );

    expect((await migrateLocalSchema(execSql)).status).toBe("behind");

    expect(
      await execSql(
        "SELECT version, state_hash, verified_progress FROM user_device_chain_checkpoints",
      ),
    ).toEqual([
      { state_hash: "c".repeat(64), verified_progress: null, version: 4 },
    ]);
    // The checkpoint still pins the chain, and asks for the chain it pins.
    const stored = await createSqliteUserDeviceChainCheckpointStore(
      () => execSql,
    )
      .beginRead()
      .loadStored(scope, { withProgress: true });
    expect(stored).toEqual({
      checkpoint: {
        stateHash: "c".repeat(64),
        userId: scope.userId,
        version: 4,
      },
      needsProgress: true,
      progress: null,
    });
  } finally {
    close();
  }
});

test("step 27 leaves a device-local table that already has the column", async () => {
  // A restore keeps this install's checkpoint table and takes the backup's
  // older ledger, so the step runs on a table already in the current shape.
  const { close, execSql } = await version26Database(
    "local-schema-device-chain-progress-restored",
  );
  try {
    await execSql(VERSION_26_CHECKPOINTS);
    await execSql(
      'ALTER TABLE "user_device_chain_checkpoints" ADD COLUMN "verified_progress" TEXT',
    );
    expect((await migrateLocalSchema(execSql)).status).toBe("behind");
    await ensureSqlTables(execSql, trustedUserIdentityPinTables);
  } finally {
    close();
  }
});

test("step 27 skips a database that never created the checkpoint table", async () => {
  const { close, execSql } = await version26Database(
    "local-schema-device-chain-progress-absent",
  );
  try {
    expect((await migrateLocalSchema(execSql)).status).toBe("behind");
    await ensureSqlTables(execSql, trustedUserIdentityPinTables);
    expect(
      await execSql(
        "SELECT name FROM pragma_table_info('user_device_chain_checkpoints') WHERE name = 'verified_progress'",
      ),
    ).toEqual([{ name: "verified_progress" }]);
  } finally {
    close();
  }
});
