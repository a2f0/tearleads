#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use tearleads_client::persistence::migrations::LocalSchemaState;
use tearleads_client::ports::{SqlQuery, SqlValue, StoragePort};
use tearleads_client::repos::identity_pins::{
    UserDeviceChainCheckpoint, advance_user_device_chain_checkpoint,
};
use tearleads_client::schema::{
    CANONICAL_LOCAL_SCHEMA_MIGRATIONS, ensure_full_database_schema, migrate_local_schema,
    migrate_local_schema_subset,
};

use crate::NativeSqliteConnection;

fn open_migrated_db() -> NativeSqliteConnection {
    let mut conn = NativeSqliteConnection::open_memory().unwrap();
    ensure_full_database_schema(&mut conn, 1_765_000_000_000).unwrap();
    conn
}

/// A stored chain is the chain of the checkpoint beside it. This writer stores
/// none, so its advance clears the one the row held.
#[test]
fn advancing_a_device_chain_checkpoint_clears_its_stored_chain() {
    let mut conn = open_migrated_db();
    let checkpoint = UserDeviceChainCheckpoint {
        identity_trust_domain: "https://api.tearleads.test".to_owned(),
        user_id: "alice".to_owned(),
        root_signing_key_fingerprint: "fp-s".to_owned(),
        root_recovery_key_fingerprint: "fp-e".to_owned(),
        version: 2,
        state_hash: "dc-h2".to_owned(),
        updated_at: "2026-01-01".to_owned(),
    };
    advance_user_device_chain_checkpoint(&mut conn, &checkpoint).unwrap();
    conn.exec(&SqlQuery {
        sql: r#"UPDATE "user_device_chain_checkpoints" SET verified_progress = '{}'"#.to_owned(),
        bindings: Vec::new(),
    })
    .unwrap();
    let stored_chain = |conn: &mut NativeSqliteConnection| {
        conn.exec(&SqlQuery {
            sql: r#"SELECT verified_progress FROM "user_device_chain_checkpoints""#.to_owned(),
            bindings: Vec::new(),
        })
        .unwrap()
        .rows[0]
            .columns
            .get("verified_progress")
            .cloned()
    };

    // The same checkpoint again changes nothing.
    advance_user_device_chain_checkpoint(&mut conn, &checkpoint).unwrap();
    assert_eq!(
        stored_chain(&mut conn),
        Some(SqlValue::Text("{}".to_owned()))
    );

    advance_user_device_chain_checkpoint(
        &mut conn,
        &UserDeviceChainCheckpoint {
            version: 3,
            state_hash: "dc-h3".to_owned(),
            ..checkpoint
        },
    )
    .unwrap();
    assert_eq!(stored_chain(&mut conn), Some(SqlValue::Null));
}

fn exec(conn: &mut NativeSqliteConnection, sql: &str) -> Vec<Vec<(String, SqlValue)>> {
    conn.exec(&SqlQuery {
        sql: sql.to_owned(),
        bindings: Vec::new(),
    })
    .unwrap()
    .rows
    .into_iter()
    .map(|row| row.columns.into_iter().collect())
    .collect()
}

/// Step 27 on a database that created the checkpoint table at version 26 and
/// holds a checkpoint: the column is added empty and the checkpoint is kept.
#[test]
fn step_27_adds_the_stored_chain_column_and_keeps_checkpoints() {
    let mut conn = NativeSqliteConnection::open_memory().unwrap();
    // Versions 2 through 26.
    let through_26 = &CANONICAL_LOCAL_SCHEMA_MIGRATIONS[..25];
    migrate_local_schema_subset(&mut conn, through_26, 1000, |_| Ok(())).unwrap();
    exec(
        &mut conn,
        r#"CREATE TABLE "user_device_chain_checkpoints" (
  "identity_trust_domain" TEXT NOT NULL,
  "user_id" TEXT NOT NULL,
  "root_signing_key_fingerprint" TEXT NOT NULL,
  "root_recovery_key_fingerprint" TEXT NOT NULL,
  "version" INTEGER NOT NULL,
  "state_hash" TEXT NOT NULL,
  "updated_at" TEXT NOT NULL,
  PRIMARY KEY ("identity_trust_domain", "user_id", "root_signing_key_fingerprint", "root_recovery_key_fingerprint")
)"#,
    );
    exec(
        &mut conn,
        r#"INSERT INTO "user_device_chain_checkpoints"
           VALUES ('https://api.tearleads.test', 'alice', 'fp-s', 'fp-e', 4, 'dc-h4', '2026-12-01')"#,
    );

    assert!(matches!(
        migrate_local_schema(&mut conn, 2000).unwrap(),
        LocalSchemaState::Behind { version: 26, .. }
    ));

    let rows = exec(
        &mut conn,
        r#"SELECT version, state_hash, verified_progress FROM "user_device_chain_checkpoints""#,
    );
    assert_eq!(
        rows,
        vec![vec![
            ("state_hash".to_owned(), SqlValue::Text("dc-h4".to_owned())),
            ("verified_progress".to_owned(), SqlValue::Null),
            ("version".to_owned(), SqlValue::Integer(4)),
        ]]
    );
    // The migrated table is the shape the current catalog requires, and a
    // second run finds nothing to do.
    ensure_full_database_schema(&mut conn, 3000).unwrap();
    assert_eq!(
        migrate_local_schema(&mut conn, 4000).unwrap(),
        LocalSchemaState::Current {
            version: tearleads_client::schema::LOCAL_SCHEMA_LATEST_VERSION
        }
    );
}
