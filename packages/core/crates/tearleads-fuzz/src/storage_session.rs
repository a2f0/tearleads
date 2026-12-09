//! Bolero property and fuzz harness for `tearleads_client::storage::StorageSession`.

use tearleads_client::ports::SqlValue;
use tearleads_client::storage::{
    CheckpointEntry, SqlBatchOutcome, SqlBatchQueryResult, StorageCommand, StorageCommandStep,
    StorageSession,
};

#[test]
fn fuzz_storage_session_monotonic_revisions_and_recovery() {
    bolero::check!()
        .with_type::<Vec<(u8, bool, String, String, i64)>>()
        .for_each(|ops| {
            let mut session = StorageSession::new(1, "fuzz-storage".to_owned());
            let mut prev_rev = session.revision();
            let mut db_rev = 0_i64;

            for (op, fail_sql, key, val, ver) in ops.iter().take(24) {
                let cmd = match op % 4 {
                    0 => StorageCommand::EnsureEngineSchema,
                    1 => StorageCommand::UpsertCheckpointsBatch {
                        entries: vec![CheckpointEntry {
                            key: key.clone(),
                            value_text: val.clone(),
                            version: *ver,
                            updated_at_ms: *ver,
                        }],
                    },
                    2 => StorageCommand::QueryCheckpointsSnapshot {
                        key_prefix: key.clone(),
                    },
                    _ => StorageCommand::DeleteCheckpoint { key: key.clone() },
                };

                let Ok(mut step) = session.begin_command(cmd) else {
                    assert!(session.is_idle());
                    assert_eq!(session.revision(), prev_rev);
                    continue;
                };

                while let StorageCommandStep::NeedSql { sql_batch, .. } = step {
                    let outcome = if *fail_sql {
                        SqlBatchOutcome {
                            batch_id: sql_batch.batch_id,
                            ok: false,
                            results: Vec::new(),
                            error_message: "injected failure".to_owned(),
                        }
                    } else {
                        let results = sql_batch
                            .queries
                            .iter()
                            .map(|q| {
                                if q.sql.starts_with("UPDATE engine_meta ") {
                                    db_rev += 1;
                                    SqlBatchQueryResult::default()
                                } else if q.sql.starts_with("SELECT int_value FROM engine_meta") {
                                    SqlBatchQueryResult {
                                        column_names: vec!["int_value".to_owned()],
                                        rows: vec![vec![SqlValue::Integer(db_rev)]],
                                        rows_affected: 0,
                                    }
                                } else if q.sql.starts_with("SELECT ") {
                                    SqlBatchQueryResult {
                                        column_names: vec![
                                            "checkpoint_key".to_owned(),
                                            "value_text".to_owned(),
                                            "version".to_owned(),
                                            "updated_at_ms".to_owned(),
                                        ],
                                        rows: vec![vec![
                                            SqlValue::Text("k".to_owned()),
                                            SqlValue::Text("v".to_owned()),
                                            SqlValue::Integer(1),
                                            SqlValue::Integer(2),
                                        ]],
                                        rows_affected: 0,
                                    }
                                } else {
                                    SqlBatchQueryResult::default()
                                }
                            })
                            .collect();
                        SqlBatchOutcome {
                            batch_id: sql_batch.batch_id,
                            ok: true,
                            results,
                            error_message: String::new(),
                        }
                    };
                    step = session
                        .resume_command(outcome)
                        .expect("matching batch_id must always advance state machine");
                }

                assert!(
                    session.is_idle(),
                    "terminal step must return session to Idle"
                );
                assert!(
                    session.revision() >= prev_rev,
                    "session revision must be monotonic"
                );
                if *fail_sql {
                    assert_eq!(
                        session.revision(),
                        prev_rev,
                        "failed SQL batch must never bump revision"
                    );
                }
                prev_rev = session.revision();
            }
        });
}
