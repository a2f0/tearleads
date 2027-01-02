#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use tearleads_client::ports::SqlValue;
use tearleads_client::repos::identity_pins::{
    UserDeviceChainCheckpoint, advance_user_device_chain_checkpoint,
};
use tearleads_client::schema::ensure_full_database_schema;

use crate::NativeSqliteConnection;
use crate::test_support::{
    assert_schema_current, assert_upgrades_from, migrate_through, open_db, query,
};

/// Alice's device chain at its second version.
pub(crate) fn sample_device_chain_checkpoint() -> UserDeviceChainCheckpoint {
    UserDeviceChainCheckpoint {
        identity_trust_domain: "https://api.tearleads.test".to_owned(),
        user_id: "alice".to_owned(),
        root_signing_key_fingerprint: "fp-s".to_owned(),
        root_recovery_key_fingerprint: "fp-e".to_owned(),
        version: 2,
        state_hash: "dc-h2".to_owned(),
        updated_at: "2026-01-01".to_owned(),
    }
}

/// A stored chain is the chain of the checkpoint beside it. This writer stores
/// none, so its advance clears the one the row held.
#[test]
fn advancing_a_device_chain_checkpoint_clears_its_stored_chain() {
    let mut conn = open_db();
    let checkpoint = sample_device_chain_checkpoint();
    advance_user_device_chain_checkpoint(&mut conn, &checkpoint).unwrap();
    query(
        &mut conn,
        r#"UPDATE "user_device_chain_checkpoints" SET verified_progress = '{}'"#,
    );
    let stored_chain = |conn: &mut NativeSqliteConnection| {
        query(
            conn,
            r#"SELECT verified_progress FROM "user_device_chain_checkpoints""#,
        )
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

/// Step 27 on a database that created the checkpoint table at version 26 and
/// holds a checkpoint: the column is added empty and the checkpoint is kept.
#[test]
fn step_27_adds_the_stored_chain_column_and_keeps_checkpoints() {
    let mut conn = NativeSqliteConnection::open_memory().unwrap();
    // Versions 2 through 26.
    migrate_through(&mut conn, 26);
    query(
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
    query(
        &mut conn,
        r#"INSERT INTO "user_device_chain_checkpoints"
           VALUES ('https://api.tearleads.test', 'alice', 'fp-s', 'fp-e', 4, 'dc-h4', '2026-12-01')"#,
    );

    assert_upgrades_from(&mut conn, 26, 2000);

    let rows: Vec<Vec<(String, SqlValue)>> = query(
        &mut conn,
        r#"SELECT version, state_hash, verified_progress FROM "user_device_chain_checkpoints""#,
    )
    .rows
    .into_iter()
    .map(|row| row.columns.into_iter().collect())
    .collect();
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
    assert_schema_current(&mut conn, 4000);
}
