import { expect, test } from "bun:test";
import { createTestExecSql } from "@tearleads/test-utils";
import { containerTables } from "../schema";
import { keyingCheckpointTables } from "../schema/keyingCheckpointSchema";
import { ensureSqlTables } from "../sqlSchema";
import { localSchemaMigrations } from "./localSchemaMigrations";
import { migrateLocalSchema } from "./migrateLocalSchema";

const CREATED_AT = "2026-09-13T00:00:00.000Z";

test("step 19 backfills verified_session_roots for single-root personal orgs from organization_founders", async () => {
  const { close, execSql } = await createTestExecSql(
    "local-schema-backfill-verified-session-roots",
  );
  try {
    await migrateLocalSchema(execSql, {
      migrations: localSchemaMigrations.slice(0, 17),
    });
    const containersTable = containerTables.find(
      (table) => table.name === "containers",
    );
    const foundersTable = keyingCheckpointTables.find(
      (table) => table.name === "organization_founders",
    );
    if (!containersTable || !foundersTable) {
      throw new Error("Expected containers and organization_founders schemas");
    }
    await execSql(containersTable.createSql);
    await execSql(foundersTable.createSql);
    await execSql(
      `INSERT INTO organization_founders
         (organization_id, user_id, signing_key_fingerprint, genesis_state_hash)
       VALUES
         ('own-org', 'victim-user', 'fp-victim', 'gen-own'),
         ('foreign-org', 'attacker-user', 'fp-attacker', 'gen-foreign'),
         ('multi-root-org', 'victim-user', 'fp-victim', 'gen-multi')`,
    );
    await execSql(
      `INSERT INTO containers
         (id, organization_id, parent_id, metadata_document_id, system_slot, local_created_at, local_updated_at)
       VALUES
         ('own-root', 'own-org', NULL, 'own-root-meta', NULL, ?, ?),
         ('own-metadata-root', 'own-org', NULL, 'own-meta-doc', 'sys_v1_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', ?, ?),
         ('own-child', 'own-org', 'own-root', 'own-child-meta', NULL, ?, ?),
         ('foreign-root', 'foreign-org', NULL, 'foreign-root-meta', NULL, ?, ?),
         ('multi-root-1', 'multi-root-org', NULL, 'multi-1-meta', NULL, ?, ?),
         ('multi-root-2', 'multi-root-org', NULL, 'multi-2-meta', NULL, ?, ?)`,
      Array.from({ length: 12 }, () => CREATED_AT),
    );

    expect((await migrateLocalSchema(execSql)).status).toBe("behind");

    expect(
      await execSql(
        `SELECT organization_id, container_id, create_signer_user_id, root_container_id, root_create_signer_user_id, parent_id, system_slot
           FROM verified_session_roots
          ORDER BY organization_id ASC`,
      ),
    ).toEqual([
      {
        container_id: "foreign-root",
        create_signer_user_id: "attacker-user",
        organization_id: "foreign-org",
        parent_id: null,
        root_container_id: "foreign-root",
        root_create_signer_user_id: "attacker-user",
        system_slot: null,
      },
      {
        container_id: "own-root",
        create_signer_user_id: "victim-user",
        organization_id: "own-org",
        parent_id: null,
        root_container_id: "own-root",
        root_create_signer_user_id: "victim-user",
        system_slot: null,
      },
    ]);
    await ensureSqlTables(execSql, containerTables);
  } finally {
    close();
  }
});
