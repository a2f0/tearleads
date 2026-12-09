//! Validation, row decoding, and direct [`StoragePort`] execution helpers for
//! [`super::StorageSession`].

use crate::ClientError;
use crate::ports::{SqlQuery, SqlValue, StoragePort};

use super::{
    CheckpointEntry, MAX_CHECKPOINT_BATCH_LEN, MAX_CHECKPOINT_KEY_LEN, MAX_CHECKPOINT_VALUE_LEN,
    SqlBatchOutcome, SqlBatchQueryResult, SqlBatchRequest,
};

pub(super) fn execute_batch_on_storage_port<S: StoragePort>(
    storage: &mut S,
    batch: &SqlBatchRequest,
) -> SqlBatchOutcome {
    let mut flat_queries = Vec::new();
    let mut group_sizes = Vec::with_capacity(batch.queries.len());

    for query in &batch.queries {
        if query.batch_bindings.is_empty() {
            flat_queries.push(SqlQuery {
                sql: query.sql.clone(),
                bindings: query.bindings.clone(),
            });
            group_sizes.push(1_usize);
        } else {
            for row in &query.batch_bindings {
                flat_queries.push(SqlQuery {
                    sql: query.sql.clone(),
                    bindings: row.clone(),
                });
            }
            group_sizes.push(query.batch_bindings.len());
        }
    }

    let flat_result = if batch.transactional {
        storage.exec_batch(&flat_queries)
    } else {
        let mut results = Vec::with_capacity(flat_queries.len());
        let mut error = None;
        for query in &flat_queries {
            match storage.exec(query) {
                Ok(res) => results.push(res),
                Err(err) => {
                    error = Some(err);
                    break;
                }
            }
        }
        error.map_or(Ok(results), Err)
    };

    match flat_result {
        Ok(flat_results) => {
            let mut results = Vec::with_capacity(group_sizes.len());
            let mut cursor = flat_results.into_iter();
            for group_size in group_sizes {
                let mut total_affected = 0_u64;
                let mut column_names: Vec<String> = Vec::new();
                let mut rows: Vec<Vec<SqlValue>> = Vec::new();
                for _ in 0..group_size {
                    if let Some(res) = cursor.next() {
                        total_affected = total_affected.saturating_add(res.rows_affected);
                        for row in res.rows {
                            if column_names.is_empty() {
                                column_names = row.columns.keys().cloned().collect();
                            }
                            let values = column_names
                                .iter()
                                .map(|col| row.columns.get(col).cloned().unwrap_or(SqlValue::Null))
                                .collect();
                            rows.push(values);
                        }
                    }
                }
                results.push(SqlBatchQueryResult {
                    column_names,
                    rows,
                    rows_affected: total_affected,
                });
            }
            SqlBatchOutcome {
                batch_id: batch.batch_id,
                ok: true,
                results,
                error_message: String::new(),
            }
        }
        Err(err) => SqlBatchOutcome {
            batch_id: batch.batch_id,
            ok: false,
            results: Vec::new(),
            error_message: err.to_string(),
        },
    }
}

pub(super) fn validate_checkpoint_key(key: &str) -> Result<(), ClientError> {
    if key.is_empty() {
        return Err(ClientError::InvalidArgument(
            "checkpoint key must not be empty".to_owned(),
        ));
    }
    if key.len() > MAX_CHECKPOINT_KEY_LEN {
        return Err(ClientError::InvalidArgument(format!(
            "checkpoint key exceeds maximum length of {MAX_CHECKPOINT_KEY_LEN} bytes"
        )));
    }
    Ok(())
}

pub(super) fn validate_checkpoint_batch(entries: &[CheckpointEntry]) -> Result<(), ClientError> {
    if entries.len() > MAX_CHECKPOINT_BATCH_LEN {
        return Err(ClientError::InvalidArgument(format!(
            "checkpoint batch exceeds maximum of {MAX_CHECKPOINT_BATCH_LEN} entries"
        )));
    }
    for entry in entries {
        validate_checkpoint_key(&entry.key)?;
        if entry.value_text.len() > MAX_CHECKPOINT_VALUE_LEN {
            return Err(ClientError::InvalidArgument(format!(
                "checkpoint value_text exceeds maximum length of {MAX_CHECKPOINT_VALUE_LEN} bytes"
            )));
        }
    }
    Ok(())
}

pub(super) fn parse_checkpoint_rows(
    result: &SqlBatchQueryResult,
) -> Result<Vec<CheckpointEntry>, String> {
    if result.rows.is_empty() {
        return Ok(Vec::new());
    }
    let find_col = |name: &str| {
        result
            .column_names
            .iter()
            .position(|col| col == name)
            .ok_or_else(|| format!("missing expected SQL column {name}"))
    };
    let key_idx = find_col("checkpoint_key")?;
    let val_idx = find_col("value_text")?;
    let ver_idx = find_col("version")?;
    let upd_idx = find_col("updated_at_ms")?;

    let mut entries = Vec::with_capacity(result.rows.len());
    for (row_idx, row) in result.rows.iter().enumerate() {
        let key = match row.get(key_idx) {
            Some(SqlValue::Text(text)) => text.clone(),
            other => {
                return Err(format!(
                    "row {row_idx} column checkpoint_key expected TEXT, got {other:?}"
                ));
            }
        };
        let value_text = match row.get(val_idx) {
            Some(SqlValue::Text(text)) => text.clone(),
            other => {
                return Err(format!(
                    "row {row_idx} column value_text expected TEXT, got {other:?}"
                ));
            }
        };
        let version = match row.get(ver_idx) {
            Some(SqlValue::Integer(val)) => *val,
            other => {
                return Err(format!(
                    "row {row_idx} column version expected INTEGER, got {other:?}"
                ));
            }
        };
        let updated_at_ms = match row.get(upd_idx) {
            Some(SqlValue::Integer(val)) => *val,
            other => {
                return Err(format!(
                    "row {row_idx} column updated_at_ms expected INTEGER, got {other:?}"
                ));
            }
        };
        entries.push(CheckpointEntry {
            key,
            value_text,
            version,
            updated_at_ms,
        });
    }
    Ok(entries)
}
