use super::*;

fn revision_result(rev: i64) -> SqlBatchQueryResult {
    SqlBatchQueryResult {
        column_names: vec!["int_value".to_owned()],
        rows: vec![vec![SqlValue::Integer(rev)]],
        rows_affected: 0,
    }
}

fn snapshot_result(entries: &[CheckpointEntry]) -> SqlBatchQueryResult {
    SqlBatchQueryResult {
        column_names: vec![
            "checkpoint_key".to_owned(),
            "value_text".to_owned(),
            "version".to_owned(),
            "updated_at_ms".to_owned(),
        ],
        rows: entries
            .iter()
            .map(|entry| {
                vec![
                    SqlValue::Text(entry.key.clone()),
                    SqlValue::Text(entry.value_text.clone()),
                    SqlValue::Integer(entry.version),
                    SqlValue::Integer(entry.updated_at_ms),
                ]
            })
            .collect(),
        rows_affected: 0,
    }
}

#[test]
fn ensure_schema_runs_two_step_trampoline_and_restores_durable_revision() {
    let mut session = StorageSession::new(1, "scope-a".to_owned());
    assert!(session.is_idle());
    assert_eq!(session.revision(), 0);

    let step1 = session
        .begin_command(StorageCommand::EnsureEngineSchema)
        .unwrap();
    let StorageCommandStep::NeedSql {
        revision,
        sql_batch,
    } = step1
    else {
        panic!("expected NeedSql");
    };
    assert_eq!(revision, 0);
    assert!(sql_batch.transactional);
    assert_eq!(sql_batch.queries.len(), 4);
    assert!(!session.is_idle());

    let step2 = session
        .resume_command(SqlBatchOutcome {
            batch_id: sql_batch.batch_id,
            ok: true,
            results: vec![
                SqlBatchQueryResult::default(),
                SqlBatchQueryResult::default(),
                SqlBatchQueryResult::default(),
                SqlBatchQueryResult::default(),
            ],
            error_message: String::new(),
        })
        .unwrap();
    let StorageCommandStep::NeedSql {
        sql_batch: readback,
        ..
    } = step2
    else {
        panic!("expected readback NeedSql");
    };
    assert!(!readback.transactional);
    assert_eq!(readback.queries.len(), 2);

    // Restoring an existing DB at durable revision 7 sets session revision to 7.
    let step3 = session
        .resume_command(SqlBatchOutcome {
            batch_id: readback.batch_id,
            ok: true,
            results: vec![revision_result(7), SqlBatchQueryResult::default()],
            error_message: String::new(),
        })
        .unwrap();
    let StorageCommandStep::Completed(output) = step3 else {
        panic!("expected Completed");
    };
    assert_eq!(output.revision, 7);
    assert_eq!(output.dirty_slices, vec!["schema"]);
    assert_eq!(output.snapshot.total_count, 0);
    assert!(session.is_idle());
    assert_eq!(session.revision(), 7);
}

#[test]
fn empty_upsert_batch_is_read_only_and_preserves_revision() {
    let mut session = StorageSession::new(2, "scope-empty".to_owned());
    let StorageCommandStep::NeedSql {
        sql_batch: empty_batch,
        ..
    } = session
        .begin_command(StorageCommand::UpsertCheckpointsBatch {
            entries: Vec::new(),
        })
        .unwrap()
    else {
        panic!("expected NeedSql");
    };
    assert!(!empty_batch.transactional);
    assert_eq!(empty_batch.queries.len(), 2);
    let StorageCommandStep::Completed(empty_out) = session
        .resume_command(SqlBatchOutcome {
            batch_id: empty_batch.batch_id,
            ok: true,
            results: vec![revision_result(0), SqlBatchQueryResult::default()],
            error_message: String::new(),
        })
        .unwrap()
    else {
        panic!("expected Completed");
    };
    assert_eq!(empty_out.revision, 0);
    assert_eq!(empty_out.dirty_slices, Vec::<String>::new());
}

#[test]
fn upsert_batch_uses_single_prepared_template_and_preserves_revision_on_rollback() {
    let mut session = StorageSession::new(2, "scope-b".to_owned());
    let entries = vec![
        CheckpointEntry {
            key: "a".to_owned(),
            value_text: "one".to_owned(),
            version: 1,
            updated_at_ms: 100,
        },
        CheckpointEntry {
            key: "b".to_owned(),
            value_text: "two".to_owned(),
            version: 2,
            updated_at_ms: 200,
        },
    ];

    let StorageCommandStep::NeedSql { sql_batch, .. } = session
        .begin_command(StorageCommand::UpsertCheckpointsBatch {
            entries: entries.clone(),
        })
        .unwrap()
    else {
        panic!("expected NeedSql");
    };
    assert!(sql_batch.transactional);
    assert_eq!(sql_batch.queries.len(), 4);
    assert_eq!(sql_batch.queries[0].batch_bindings.len(), 2);

    let failed = session
        .resume_command(SqlBatchOutcome {
            batch_id: sql_batch.batch_id,
            ok: false,
            results: Vec::new(),
            error_message: "SQLITE_CONSTRAINT".to_owned(),
        })
        .unwrap();
    assert_eq!(
        failed,
        StorageCommandStep::Failed {
            revision: 0,
            error_message: "SQLITE_CONSTRAINT".to_owned(),
        }
    );
    assert!(session.is_idle());
    assert_eq!(session.revision(), 0);

    let StorageCommandStep::NeedSql { sql_batch, .. } = session
        .begin_command(StorageCommand::UpsertCheckpointsBatch {
            entries: entries.clone(),
        })
        .unwrap()
    else {
        panic!("expected NeedSql");
    };
    let completed = session
        .resume_command(SqlBatchOutcome {
            batch_id: sql_batch.batch_id,
            ok: true,
            results: vec![
                SqlBatchQueryResult {
                    column_names: Vec::new(),
                    rows: Vec::new(),
                    rows_affected: 2,
                },
                SqlBatchQueryResult {
                    column_names: Vec::new(),
                    rows: Vec::new(),
                    rows_affected: 1,
                },
                revision_result(1),
                snapshot_result(&entries),
            ],
            error_message: String::new(),
        })
        .unwrap();
    let StorageCommandStep::Completed(output) = completed else {
        panic!("expected Completed");
    };
    assert_eq!(output.revision, 1);
    assert_eq!(output.snapshot.entries, entries);
    assert_eq!(output.snapshot.total_count, 2);
}

#[test]
fn rejects_mismatched_batch_id_and_double_begin() {
    let mut session = StorageSession::new(3, "scope-c".to_owned());
    let StorageCommandStep::NeedSql { sql_batch, .. } = session
        .begin_command(StorageCommand::QueryCheckpointsSnapshot {
            key_prefix: String::new(),
        })
        .unwrap()
    else {
        panic!("expected NeedSql");
    };

    assert!(
        session
            .begin_command(StorageCommand::EnsureEngineSchema)
            .is_err()
    );
    assert!(
        session
            .resume_command(SqlBatchOutcome {
                batch_id: sql_batch.batch_id + 99,
                ok: true,
                results: vec![revision_result(0), SqlBatchQueryResult::default()],
                error_message: String::new(),
            })
            .is_err()
    );
    let step = session
        .resume_command(SqlBatchOutcome {
            batch_id: sql_batch.batch_id,
            ok: true,
            results: vec![revision_result(4), SqlBatchQueryResult::default()],
            error_message: String::new(),
        })
        .unwrap();
    let StorageCommandStep::Completed(out) = step else {
        panic!("expected Completed");
    };
    assert_eq!(out.revision, 4);
    assert_eq!(session.revision(), 4);
}

#[test]
fn registry_enforces_scope_isolation_and_capacity() {
    let mut registry = StorageSessionRegistry::new();
    let mut ids = Vec::new();
    for idx in 0..MAX_STORAGE_SESSIONS {
        let (id, rev) = registry.open(format!("scope-{idx}")).unwrap();
        assert_eq!(rev, 0);
        ids.push(id);
    }
    assert!(registry.open("overflow".to_owned()).is_err());
    assert!(registry.get_mut(ids[0], "wrong-scope").is_err());
    assert!(!registry.close(ids[0], "wrong-scope").unwrap());
    assert!(registry.close(ids[0], "scope-0").unwrap());
    assert!(registry.open("reclaimed".to_owned()).is_ok());
}

fn rpc_call<Req: tearleads_proto::Message, Resp: tearleads_proto::Message + Default>(
    method: &str,
    req: &Req,
) -> Resp {
    use tearleads_proto::Message as _;
    use tearleads_proto::v1::{RpcRequest, RpcResponse, rpc_response};

    let env = RpcRequest {
        method: method.to_owned(),
        payload: req.encode_to_vec(),
    };
    let out = crate::dispatch_bytes(&env.encode_to_vec());
    let resp = RpcResponse::decode(out.as_slice()).unwrap();
    match &resp.result {
        Some(rpc_response::Result::Payload(bytes)) => Resp::decode(bytes.as_slice()).unwrap(),
        other => panic!("expected payload, got {other:?}"),
    }
}

#[test]
fn rpc_open_begin_resume_close_round_trips() {
    use tearleads_proto::client::v1::{
        BeginStorageCommandRequest, BeginStorageCommandResponse, CloseStorageSessionRequest,
        CloseStorageSessionResponse, EnsureEngineSchemaCommand, OpenStorageSessionRequest,
        OpenStorageSessionResponse, ResumeStorageCommandRequest, ResumeStorageCommandResponse,
        SqlBatchOutcomeMessage, SqlQueryResultMessage, SqlRowMessage, SqlValueMessage,
        StorageCommandMessage, StorageStepStatus, sql_value_message, storage_command_message,
    };

    let scope = "rpc-storage-session-test".to_owned();
    let opened: OpenStorageSessionResponse = rpc_call(
        "tearleads.client.v1.ClientStorageSessionService/OpenStorageSession",
        &OpenStorageSessionRequest {
            scope_key: scope.clone(),
        },
    );
    assert!(opened.session_id > 0);
    assert_eq!(opened.revision, 0);

    let step1: BeginStorageCommandResponse = rpc_call(
        "tearleads.client.v1.ClientStorageSessionService/BeginStorageCommand",
        &BeginStorageCommandRequest {
            session_id: opened.session_id,
            scope_key: scope.clone(),
            command: Some(StorageCommandMessage {
                command: Some(storage_command_message::Command::EnsureSchema(
                    EnsureEngineSchemaCommand {},
                )),
            }),
        },
    );
    let s1 = step1.step.unwrap();
    assert_eq!(s1.status, i32::from(StorageStepStatus::NeedSql));
    let b1 = s1.sql_batch.unwrap();
    assert_eq!(b1.queries.len(), 4);

    let step2: ResumeStorageCommandResponse = rpc_call(
        "tearleads.client.v1.ClientStorageSessionService/ResumeStorageCommand",
        &ResumeStorageCommandRequest {
            session_id: opened.session_id,
            scope_key: scope.clone(),
            outcome: Some(SqlBatchOutcomeMessage {
                batch_id: b1.batch_id,
                ok: true,
                results: vec![
                    SqlQueryResultMessage::default(),
                    SqlQueryResultMessage::default(),
                    SqlQueryResultMessage::default(),
                    SqlQueryResultMessage::default(),
                ],
                error_message: String::new(),
            }),
        },
    );
    let s2 = step2.step.unwrap();
    assert_eq!(s2.status, i32::from(StorageStepStatus::NeedSql));
    let b2 = s2.sql_batch.unwrap();

    let step3: ResumeStorageCommandResponse = rpc_call(
        "tearleads.client.v1.ClientStorageSessionService/ResumeStorageCommand",
        &ResumeStorageCommandRequest {
            session_id: opened.session_id,
            scope_key: scope.clone(),
            outcome: Some(SqlBatchOutcomeMessage {
                batch_id: b2.batch_id,
                ok: true,
                results: vec![
                    SqlQueryResultMessage {
                        column_names: vec!["int_value".to_owned()],
                        rows: vec![SqlRowMessage {
                            values: vec![SqlValueMessage {
                                value: Some(sql_value_message::Value::IntegerValue(3)),
                            }],
                        }],
                        rows_affected: 0,
                    },
                    SqlQueryResultMessage::default(),
                ],
                error_message: String::new(),
            }),
        },
    );
    let s3 = step3.step.unwrap();
    assert_eq!(s3.status, i32::from(StorageStepStatus::Completed));
    assert_eq!(s3.revision, 3);

    let closed: CloseStorageSessionResponse = rpc_call(
        "tearleads.client.v1.ClientStorageSessionService/CloseStorageSession",
        &CloseStorageSessionRequest {
            session_id: opened.session_id,
            scope_key: scope,
        },
    );
    assert!(closed.closed);
}

#[test]
fn rpc_rejects_missing_command_missing_outcome_and_false_is_null() {
    use tearleads_proto::Message as _;
    use tearleads_proto::client::v1::{
        BeginStorageCommandRequest, CloseStorageSessionRequest, CloseStorageSessionResponse,
        OpenStorageSessionRequest, OpenStorageSessionResponse, QueryCheckpointsSnapshotCommand,
        ResumeStorageCommandRequest, SqlBatchOutcomeMessage, SqlQueryResultMessage, SqlRowMessage,
        SqlValueMessage, StorageCommandMessage, sql_value_message, storage_command_message,
    };
    use tearleads_proto::v1::{ErrorCode, RpcRequest, RpcResponse, rpc_response};

    fn expect_invalid_arg<Req: tearleads_proto::Message>(method: &str, req: &Req) {
        let env = RpcRequest {
            method: method.to_owned(),
            payload: req.encode_to_vec(),
        };
        let out = crate::dispatch_bytes(&env.encode_to_vec());
        let resp = RpcResponse::decode(out.as_slice()).unwrap();
        match &resp.result {
            Some(rpc_response::Result::Error(err)) => {
                assert_eq!(err.code, i32::from(ErrorCode::InvalidArgument));
            }
            other => panic!("expected InvalidArgument for {method}, got {other:?}"),
        }
    }

    let scope = "rpc-validation-test".to_owned();
    let opened: OpenStorageSessionResponse = rpc_call(
        "tearleads.client.v1.ClientStorageSessionService/OpenStorageSession",
        &OpenStorageSessionRequest {
            scope_key: scope.clone(),
        },
    );

    // Missing command rejected.
    expect_invalid_arg(
        "tearleads.client.v1.ClientStorageSessionService/BeginStorageCommand",
        &BeginStorageCommandRequest {
            session_id: opened.session_id,
            scope_key: scope.clone(),
            command: None,
        },
    );

    // Begin a real command so session awaits an outcome.
    let step1: tearleads_proto::client::v1::BeginStorageCommandResponse = rpc_call(
        "tearleads.client.v1.ClientStorageSessionService/BeginStorageCommand",
        &BeginStorageCommandRequest {
            session_id: opened.session_id,
            scope_key: scope.clone(),
            command: Some(StorageCommandMessage {
                command: Some(storage_command_message::Command::QuerySnapshot(
                    QueryCheckpointsSnapshotCommand {
                        key_prefix: String::new(),
                    },
                )),
            }),
        },
    );
    let batch_id = step1.step.unwrap().sql_batch.unwrap().batch_id;

    // Missing outcome rejected.
    expect_invalid_arg(
        "tearleads.client.v1.ClientStorageSessionService/ResumeStorageCommand",
        &ResumeStorageCommandRequest {
            session_id: opened.session_id,
            scope_key: scope.clone(),
            outcome: None,
        },
    );

    // Explicit `is_null = false` rejected.
    expect_invalid_arg(
        "tearleads.client.v1.ClientStorageSessionService/ResumeStorageCommand",
        &ResumeStorageCommandRequest {
            session_id: opened.session_id,
            scope_key: scope.clone(),
            outcome: Some(SqlBatchOutcomeMessage {
                batch_id,
                ok: true,
                results: vec![SqlQueryResultMessage {
                    column_names: vec!["c".to_owned()],
                    rows: vec![SqlRowMessage {
                        values: vec![SqlValueMessage {
                            value: Some(sql_value_message::Value::IsNull(false)),
                        }],
                    }],
                    rows_affected: 0,
                }],
                error_message: String::new(),
            }),
        },
    );

    let closed: CloseStorageSessionResponse = rpc_call(
        "tearleads.client.v1.ClientStorageSessionService/CloseStorageSession",
        &CloseStorageSessionRequest {
            session_id: opened.session_id,
            scope_key: scope,
        },
    );
    assert!(closed.closed);
}
