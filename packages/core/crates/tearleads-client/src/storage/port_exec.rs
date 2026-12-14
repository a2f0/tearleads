//! Validation, row decoding, and direct [`StoragePort`] execution helpers for
//! [`super::StorageSession`].

use crate::ClientError;
use crate::ports::{SqlQuery, SqlValue, StoragePort};

use super::{
    CheckpointEntry, MAX_CHECKPOINT_BATCH_LEN, MAX_CHECKPOINT_KEY_LEN, MAX_CHECKPOINT_VALUE_LEN,
    SqlBatchOutcome, SqlBatchQueryResult, SqlBatchRequest,
};

pub(super) const CREATE_ENGINE_META_TABLE_SQL: &str = "\
CREATE TABLE IF NOT EXISTS engine_meta (\
  meta_key TEXT PRIMARY KEY NOT NULL,\
  int_value INTEGER NOT NULL\
)";

pub(super) const SEED_ENGINE_REVISION_SQL: &str = "\
INSERT OR IGNORE INTO engine_meta (meta_key, int_value) VALUES ('revision', 0)";

pub(super) const BUMP_ENGINE_REVISION_SQL: &str = "\
UPDATE engine_meta SET int_value = int_value + 1 WHERE meta_key = 'revision'";

pub(super) const SELECT_ENGINE_REVISION_SQL: &str = "\
SELECT int_value FROM engine_meta WHERE meta_key = 'revision'";

pub(super) const CREATE_ENGINE_CHECKPOINTS_TABLE_SQL: &str = "\
CREATE TABLE IF NOT EXISTS engine_checkpoints (\
  checkpoint_key TEXT PRIMARY KEY NOT NULL,\
  value_text TEXT NOT NULL,\
  version INTEGER NOT NULL,\
  updated_at_ms INTEGER NOT NULL\
)";

pub(super) const UPSERT_ENGINE_CHECKPOINT_SQL: &str = "\
INSERT INTO engine_checkpoints (checkpoint_key, value_text, version, updated_at_ms) \
VALUES (?1, ?2, ?3, ?4) \
ON CONFLICT(checkpoint_key) DO UPDATE SET \
  value_text = excluded.value_text, \
  version = excluded.version, \
  updated_at_ms = excluded.updated_at_ms";

pub(super) const DELETE_ENGINE_CHECKPOINT_SQL: &str =
    "DELETE FROM engine_checkpoints WHERE checkpoint_key = ?1";

pub(super) const SELECT_ALL_CHECKPOINTS_SQL: &str = "\
SELECT checkpoint_key, value_text, version, updated_at_ms \
FROM engine_checkpoints \
ORDER BY checkpoint_key ASC";

pub(super) const SELECT_PREFIX_BOUNDED_CHECKPOINTS_SQL: &str = "\
SELECT checkpoint_key, value_text, version, updated_at_ms \
FROM engine_checkpoints \
WHERE checkpoint_key >= ?1 AND checkpoint_key < ?2 \
ORDER BY checkpoint_key ASC";

pub(super) const SELECT_PREFIX_UNBOUNDED_CHECKPOINTS_SQL: &str = "\
SELECT checkpoint_key, value_text, version, updated_at_ms \
FROM engine_checkpoints \
WHERE checkpoint_key >= ?1 \
ORDER BY checkpoint_key ASC";

/// Computes the tightest exclusive UTF-8 upper bound for `prefix` so prefix
/// queries can use the `checkpoint_key` primary-key B-tree index directly while
/// matching SQL wildcard characters (`%`, `_`) literally.
pub(super) fn prefix_exclusive_upper_bound(prefix: &str) -> Option<String> {
    let mut chars: Vec<char> = prefix.chars().collect();
    while let Some(last) = chars.pop() {
        let code = u32::from(last);
        let next_code = if code == 0xD7FF {
            0xE000
        } else if code < u32::from(char::MAX) {
            code + 1
        } else {
            continue;
        };
        if let Some(next_char) = char::from_u32(next_code) {
            chars.push(next_char);
            return Some(chars.into_iter().collect());
        }
    }
    None
}

fn convert_rows_to_columnar(result: crate::ports::SqlQueryResult) -> SqlBatchQueryResult {
    let mut column_names: Vec<String> = Vec::new();
    let mut rows: Vec<Vec<SqlValue>> = Vec::with_capacity(result.rows.len());
    for row in result.rows {
        if column_names.is_empty() {
            column_names = row.columns.keys().cloned().collect();
        }
        let values = column_names
            .iter()
            .map(|col| row.columns.get(col).cloned().unwrap_or(SqlValue::Null))
            .collect();
        rows.push(values);
    }
    SqlBatchQueryResult {
        column_names,
        rows,
        rows_affected: result.rows_affected,
    }
}

pub(super) fn execute_batch_on_storage_port<S: StoragePort>(
    storage: &mut S,
    batch: &SqlBatchRequest,
) -> SqlBatchOutcome {
    let exec_queries =
        |storage: &mut S| -> Result<Vec<SqlBatchQueryResult>, crate::ports::PortError> {
            let mut results = Vec::with_capacity(batch.queries.len());
            for query in &batch.queries {
                if query.batch_bindings.is_empty() {
                    let res = storage.exec(&SqlQuery {
                        sql: query.sql.clone(),
                        bindings: query.bindings.clone(),
                    })?;
                    results.push(convert_rows_to_columnar(res));
                } else {
                    let rows_affected = storage.exec_many(&query.sql, &query.batch_bindings)?;
                    results.push(SqlBatchQueryResult {
                        column_names: Vec::new(),
                        rows: Vec::new(),
                        rows_affected,
                    });
                }
            }
            Ok(results)
        };

    let batch_result = if batch.transactional {
        let begin = SqlQuery {
            sql: "BEGIN".to_owned(),
            bindings: Vec::new(),
        };
        let commit = SqlQuery {
            sql: "COMMIT".to_owned(),
            bindings: Vec::new(),
        };
        let rollback = SqlQuery {
            sql: "ROLLBACK".to_owned(),
            bindings: Vec::new(),
        };
        match storage.exec(&begin) {
            Err(err) => Err(err),
            Ok(_) => match exec_queries(storage) {
                Ok(results) => match storage.exec(&commit) {
                    Ok(_) => Ok(results),
                    Err(err) => {
                        let _ = storage.exec(&rollback);
                        Err(err)
                    }
                },
                Err(err) => {
                    let _ = storage.exec(&rollback);
                    Err(err)
                }
            },
        }
    } else {
        exec_queries(storage)
    };

    match batch_result {
        Ok(results) => SqlBatchOutcome {
            batch_id: batch.batch_id,
            ok: true,
            results,
            error_message: String::new(),
        },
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

pub(super) fn parse_durable_revision(result: &SqlBatchQueryResult) -> Result<u64, String> {
    let Some(first_row) = result.rows.first() else {
        return Err("engine_meta revision row missing".to_owned());
    };
    let value_idx = result
        .column_names
        .iter()
        .position(|col| col == "int_value")
        .ok_or_else(|| "missing expected SQL column int_value".to_owned())?;
    match first_row.get(value_idx) {
        Some(SqlValue::Integer(val)) if *val >= 0 => {
            u64::try_from(*val).map_err(|_| "engine_meta revision overflow".to_owned())
        }
        other => Err(format!(
            "engine_meta int_value expected non-negative INTEGER, got {}",
            SqlValue::kind_name(other)
        )),
    }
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
                    "row {row_idx} column checkpoint_key expected TEXT, got {}",
                    SqlValue::kind_name(other)
                ));
            }
        };
        let value_text = match row.get(val_idx) {
            Some(SqlValue::Text(text)) => text.clone(),
            other => {
                return Err(format!(
                    "row {row_idx} column value_text expected TEXT, got {}",
                    SqlValue::kind_name(other)
                ));
            }
        };
        let version = match row.get(ver_idx) {
            Some(SqlValue::Integer(val)) => *val,
            other => {
                return Err(format!(
                    "row {row_idx} column version expected INTEGER, got {}",
                    SqlValue::kind_name(other)
                ));
            }
        };
        let updated_at_ms = match row.get(upd_idx) {
            Some(SqlValue::Integer(val)) => *val,
            other => {
                return Err(format!(
                    "row {row_idx} column updated_at_ms expected INTEGER, got {}",
                    SqlValue::kind_name(other)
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

#[cfg(test)]
mod tests {
    #![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

    use crate::ports::{PortError, SqlQuery, SqlQueryResult, SqlValue, StoragePort};
    use crate::storage::{SqlBatchQuery, SqlBatchRequest};

    use super::execute_batch_on_storage_port;

    struct RecordingPort {
        log: Vec<String>,
        fail_on: Option<&'static str>,
        exec_many_count: usize,
    }

    impl StoragePort for RecordingPort {
        fn exec(&mut self, query: &SqlQuery) -> Result<SqlQueryResult, PortError> {
            self.log.push(query.sql.clone());
            if self.fail_on == Some(query.sql.as_str()) {
                return Err(PortError::Io(format!("boom on {}", query.sql)));
            }
            Ok(SqlQueryResult {
                rows: Vec::new(),
                rows_affected: 1,
            })
        }

        fn exec_many(
            &mut self,
            sql: &str,
            batch_bindings: &[Vec<SqlValue>],
        ) -> Result<u64, PortError> {
            self.exec_many_count += 1;
            self.log.push(format!("MANY:{sql}"));
            if self.fail_on == Some(sql) {
                return Err(PortError::Busy("SQLITE_BUSY".to_owned()));
            }
            Ok(u64::try_from(batch_bindings.len()).unwrap_or(0))
        }
    }

    #[test]
    fn execute_batch_uses_exec_many_and_rolls_back_on_query_or_commit_failure() {
        let mut ok_port = RecordingPort {
            log: Vec::new(),
            fail_on: None,
            exec_many_count: 0,
        };
        let batch = SqlBatchRequest {
            batch_id: 7,
            transactional: true,
            queries: vec![
                SqlBatchQuery::many(
                    "UPSERT",
                    vec![vec![SqlValue::Integer(1)], vec![SqlValue::Integer(2)]],
                ),
                SqlBatchQuery::single("BUMP", Vec::new()),
            ],
        };
        let out = execute_batch_on_storage_port(&mut ok_port, &batch);
        assert!(out.ok);
        assert_eq!(ok_port.exec_many_count, 1);
        assert_eq!(out.results.len(), 2);
        assert_eq!(out.results[0].rows_affected, 2);
        assert_eq!(out.results[1].rows_affected, 1);
        assert_eq!(ok_port.log, vec!["BEGIN", "MANY:UPSERT", "BUMP", "COMMIT"]);

        let mut fail_mid = RecordingPort {
            log: Vec::new(),
            fail_on: Some("BUMP"),
            exec_many_count: 0,
        };
        let err_mid = execute_batch_on_storage_port(&mut fail_mid, &batch);
        assert!(!err_mid.ok);
        assert!(err_mid.error_message.contains("boom on BUMP"));
        assert_eq!(
            fail_mid.log,
            vec!["BEGIN", "MANY:UPSERT", "BUMP", "ROLLBACK"]
        );

        let mut fail_commit = RecordingPort {
            log: Vec::new(),
            fail_on: Some("COMMIT"),
            exec_many_count: 0,
        };
        let err_commit = execute_batch_on_storage_port(&mut fail_commit, &batch);
        assert!(!err_commit.ok);
        assert!(err_commit.error_message.contains("boom on COMMIT"));
        assert_eq!(
            fail_commit.log,
            vec!["BEGIN", "MANY:UPSERT", "BUMP", "COMMIT", "ROLLBACK"]
        );
    }
}
