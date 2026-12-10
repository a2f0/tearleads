#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use tearleads_client::ports::{SqlQuery, SqlValue, StoragePort};
use tearleads_client::repos::identity_pins::{
    UserDeviceChainCheckpoint, advance_user_device_chain_checkpoint,
};
use tearleads_client::schema::ensure_full_database_schema;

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
