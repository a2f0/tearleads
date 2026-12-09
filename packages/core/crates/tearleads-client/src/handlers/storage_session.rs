//! Protobuf RPC handler for `tearleads.client.v1.ClientStorageSessionService`.

use tearleads_proto::client::v1::{
    BeginStorageCommandRequest, BeginStorageCommandResponse, CheckpointEntryMessage,
    CheckpointsSnapshotMessage, ClientStorageSessionServiceHandler, CloseStorageSessionRequest,
    CloseStorageSessionResponse, OpenStorageSessionRequest, OpenStorageSessionResponse,
    ResumeStorageCommandRequest, ResumeStorageCommandResponse, SqlBatchOutcomeMessage,
    SqlBatchRequestMessage, SqlBindRowMessage, SqlQueryMessage, SqlQueryResultMessage,
    SqlRowMessage, SqlValueMessage, StorageCommandMessage, StorageCommandStepMessage,
    StorageStepStatus, sql_value_message, storage_command_message,
};

use crate::ClientError;
use crate::ports::SqlValue;
use crate::storage::{
    CheckpointEntry, CheckpointsSnapshot, SqlBatchOutcome, SqlBatchQuery, SqlBatchQueryResult,
    SqlBatchRequest, StorageCommand, StorageCommandStep, with_global_storage_registry,
};

pub(super) struct ClientStorageSessionHandler;

impl ClientStorageSessionServiceHandler for ClientStorageSessionHandler {
    type Error = ClientError;

    fn open_storage_session(
        &self,
        request: OpenStorageSessionRequest,
    ) -> Result<OpenStorageSessionResponse, Self::Error> {
        let (session_id, revision) =
            with_global_storage_registry(|registry| registry.open(request.scope_key))?;
        Ok(OpenStorageSessionResponse {
            session_id,
            revision,
        })
    }

    fn begin_storage_command(
        &self,
        request: BeginStorageCommandRequest,
    ) -> Result<BeginStorageCommandResponse, Self::Error> {
        let command = decode_command(request.command)?;
        let step = with_global_storage_registry(|registry| {
            let session = registry.get_mut(request.session_id, &request.scope_key)?;
            session.begin_command(command)
        })?;
        Ok(BeginStorageCommandResponse {
            step: Some(encode_step(step)),
        })
    }

    fn resume_storage_command(
        &self,
        request: ResumeStorageCommandRequest,
    ) -> Result<ResumeStorageCommandResponse, Self::Error> {
        let outcome = decode_batch_outcome(request.outcome)?;
        let step = with_global_storage_registry(|registry| {
            let session = registry.get_mut(request.session_id, &request.scope_key)?;
            session.resume_command(outcome)
        })?;
        Ok(ResumeStorageCommandResponse {
            step: Some(encode_step(step)),
        })
    }

    fn close_storage_session(
        &self,
        request: CloseStorageSessionRequest,
    ) -> Result<CloseStorageSessionResponse, Self::Error> {
        let closed = with_global_storage_registry(|registry| {
            registry.close(request.session_id, &request.scope_key)
        })?;
        Ok(CloseStorageSessionResponse { closed })
    }
}

fn decode_command(message: Option<StorageCommandMessage>) -> Result<StorageCommand, ClientError> {
    let command = message
        .and_then(|msg| msg.command)
        .ok_or_else(|| ClientError::InvalidArgument("storage command is required".to_owned()))?;
    match command {
        storage_command_message::Command::EnsureSchema(_) => Ok(StorageCommand::EnsureEngineSchema),
        storage_command_message::Command::UpsertCheckpoints(batch) => {
            let entries = batch
                .entries
                .into_iter()
                .map(|entry| CheckpointEntry {
                    key: entry.key,
                    value_text: entry.value_text,
                    version: entry.version,
                    updated_at_ms: entry.updated_at_ms,
                })
                .collect();
            Ok(StorageCommand::UpsertCheckpointsBatch { entries })
        }
        storage_command_message::Command::QuerySnapshot(query) => {
            Ok(StorageCommand::QueryCheckpointsSnapshot {
                key_prefix: query.key_prefix,
            })
        }
        storage_command_message::Command::DeleteCheckpoint(delete) => {
            Ok(StorageCommand::DeleteCheckpoint { key: delete.key })
        }
    }
}

fn decode_batch_outcome(
    message: Option<SqlBatchOutcomeMessage>,
) -> Result<SqlBatchOutcome, ClientError> {
    let outcome = message
        .ok_or_else(|| ClientError::InvalidArgument("sql batch outcome is required".to_owned()))?;
    let results = outcome
        .results
        .into_iter()
        .map(decode_query_result)
        .collect::<Result<Vec<_>, _>>()?;
    Ok(SqlBatchOutcome {
        batch_id: outcome.batch_id,
        ok: outcome.ok,
        results,
        error_message: outcome.error_message,
    })
}

fn decode_query_result(message: SqlQueryResultMessage) -> Result<SqlBatchQueryResult, ClientError> {
    let rows = message
        .rows
        .into_iter()
        .map(decode_row)
        .collect::<Result<Vec<_>, _>>()?;
    Ok(SqlBatchQueryResult {
        column_names: message.column_names,
        rows,
        rows_affected: message.rows_affected,
    })
}

fn decode_row(message: SqlRowMessage) -> Result<Vec<SqlValue>, ClientError> {
    message
        .values
        .into_iter()
        .map(|val| decode_sql_value(Some(val)))
        .collect()
}

fn decode_sql_value(message: Option<SqlValueMessage>) -> Result<SqlValue, ClientError> {
    let Some(value) = message.and_then(|msg| msg.value) else {
        return Ok(SqlValue::Null);
    };
    match value {
        sql_value_message::Value::IsNull(true) => Ok(SqlValue::Null),
        sql_value_message::Value::IsNull(false) => Err(ClientError::InvalidArgument(
            "SqlValueMessage is_null must be true when set".to_owned(),
        )),
        sql_value_message::Value::IntegerValue(val) => Ok(SqlValue::Integer(val)),
        sql_value_message::Value::RealValue(val) => Ok(SqlValue::Real(val)),
        sql_value_message::Value::TextValue(text) => Ok(SqlValue::Text(text)),
        sql_value_message::Value::BlobValue(bytes) => Ok(SqlValue::Blob(bytes)),
    }
}

fn encode_step(step: StorageCommandStep) -> StorageCommandStepMessage {
    match step {
        StorageCommandStep::NeedSql {
            revision,
            sql_batch,
        } => StorageCommandStepMessage {
            status: StorageStepStatus::NeedSql.into(),
            revision,
            dirty_slices: Vec::new(),
            sql_batch: Some(encode_batch_request(sql_batch)),
            checkpoints_snapshot: None,
            error_message: String::new(),
        },
        StorageCommandStep::Completed(output) => StorageCommandStepMessage {
            status: StorageStepStatus::Completed.into(),
            revision: output.revision,
            dirty_slices: output.dirty_slices,
            sql_batch: None,
            checkpoints_snapshot: Some(encode_snapshot(output.snapshot)),
            error_message: String::new(),
        },
        StorageCommandStep::Failed {
            revision,
            error_message,
        } => StorageCommandStepMessage {
            status: StorageStepStatus::Failed.into(),
            revision,
            dirty_slices: Vec::new(),
            sql_batch: None,
            checkpoints_snapshot: None,
            error_message,
        },
    }
}

fn encode_batch_request(batch: SqlBatchRequest) -> SqlBatchRequestMessage {
    SqlBatchRequestMessage {
        batch_id: batch.batch_id,
        transactional: batch.transactional,
        queries: batch.queries.into_iter().map(encode_query).collect(),
    }
}

fn encode_query(query: SqlBatchQuery) -> SqlQueryMessage {
    SqlQueryMessage {
        sql: query.sql,
        bindings: query.bindings.into_iter().map(encode_sql_value).collect(),
        batch_bindings: query
            .batch_bindings
            .into_iter()
            .map(|row| SqlBindRowMessage {
                values: row.into_iter().map(encode_sql_value).collect(),
            })
            .collect(),
    }
}

fn encode_sql_value(value: SqlValue) -> SqlValueMessage {
    let encoded = match value {
        SqlValue::Null => sql_value_message::Value::IsNull(true),
        SqlValue::Integer(val) => sql_value_message::Value::IntegerValue(val),
        SqlValue::Real(val) => sql_value_message::Value::RealValue(val),
        SqlValue::Text(text) => sql_value_message::Value::TextValue(text),
        SqlValue::Blob(bytes) => sql_value_message::Value::BlobValue(bytes),
    };
    SqlValueMessage {
        value: Some(encoded),
    }
}

fn encode_snapshot(snapshot: CheckpointsSnapshot) -> CheckpointsSnapshotMessage {
    CheckpointsSnapshotMessage {
        revision: snapshot.revision,
        entries: snapshot
            .entries
            .into_iter()
            .map(|entry| CheckpointEntryMessage {
                key: entry.key,
                value_text: entry.value_text,
                version: entry.version,
                updated_at_ms: entry.updated_at_ms,
            })
            .collect(),
        total_count: snapshot.total_count,
    }
}
