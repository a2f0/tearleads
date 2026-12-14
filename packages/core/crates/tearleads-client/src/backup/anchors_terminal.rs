//! Monotonic restore merges and verification for terminal security anchors:
//! `document_purge_checkpoints` and `security_incidents`.

use std::cmp::Ordering;
use std::collections::{BTreeMap, HashSet};
use std::fmt::Write as _;

use tearleads_core::canonical::{CanonicalJson, compare_canonical_strings, parse_canonical_json};
use tearleads_core::hash::sha256_bytes;

use super::table::{
    BackupRow, BackupSqlValue, BackupTable, ScopeRowMap, is_canonical_iso_timestamp,
    map_backup_rows_by_scope, project_backup_row, require_hash, require_positive_integer,
    require_string, require_timestamp_ms, validate_backup_table_columns,
};
use super::{BackupError, DocumentPurgeConflict};
use crate::repos::checkpoints::{
    DocumentPurgeCheckpointDecision, DocumentPurgeCheckpointRef,
    decide_document_purge_checkpoint_transition,
};

const PURGE_TABLE: &str = "document_purge_checkpoints";
const PURGE_LABEL: &str = "Document purge checkpoint";
const PURGE_COLUMNS: &[&str] = &[
    "document_id",
    "organization_id",
    "document_manifest_hash",
    "purge_event_hash",
    "updated_at",
];

const INCIDENT_TABLE: &str = "security_incidents";
const INCIDENT_LABEL: &str = "Security incident";
const INCIDENT_IDENTITY_COLUMNS: &[&str] = &[
    "trust_domain",
    "code",
    "operation",
    "object_kind",
    "object_id",
    "organization_id",
    "evidence_hashes",
];
const INCIDENT_COLUMNS: &[&str] = &[
    "id",
    "trust_domain",
    "code",
    "operation",
    "object_kind",
    "object_id",
    "organization_id",
    "evidence_hashes",
    "detected_at",
    "last_detected_at",
    "occurrence_count",
];

const FUTURE_CLOCK_TOLERANCE_MS: f64 = 5.0 * 60.0 * 1000.0;
const MAX_RETAINED_INCIDENTS_PER_DOMAIN: usize = 1_000;

fn hex_lower(bytes: &[u8]) -> String {
    let mut out = String::with_capacity(bytes.len() * 2);
    for byte in bytes {
        let _ = write!(out, "{byte:02x}");
    }
    out
}

fn read_incident_text<'a>(row: &'a BackupRow, column: &str) -> Result<&'a str, BackupError> {
    match row.get(column) {
        Some(BackupSqlValue::String(text)) => Ok(text.as_str()),
        _ => Err(BackupError::invalid(format!(
            "{INCIDENT_LABEL} backup has an invalid {column} value"
        ))),
    }
}

fn validate_purge_row(row: &BackupRow) -> Result<(), BackupError> {
    let _ = require_string(row, "document_id", PURGE_LABEL)?;
    let _ = require_string(row, "organization_id", PURGE_LABEL)?;
    let _ = require_hash(row, "document_manifest_hash", PURGE_LABEL)?;
    let _ = require_hash(row, "purge_event_hash", PURGE_LABEL)?;
    let _ = require_timestamp_ms(row, "updated_at", PURGE_LABEL)?;
    Ok(())
}

/// Monotonically merges `document_purge_checkpoints`, returning structured
/// [`BackupError::PurgeConflict`] evidence when a backup disagrees with a
/// locally verified purge checkpoint.
///
/// # Errors
///
/// Returns [`BackupError::Invalid`] on malformed data or
/// [`BackupError::PurgeConflict`] when immutable columns disagree.
pub fn merge_document_purge_checkpoints(
    current: Option<&BackupTable>,
    restored: Option<&BackupTable>,
) -> Result<Option<BackupTable>, BackupError> {
    let Some(template) = current.or(restored) else {
        return Ok(None);
    };
    let read_rows = |table: Option<&BackupTable>| -> Result<ScopeRowMap, BackupError> {
        let Some(table) = table else {
            return Ok(ScopeRowMap::default());
        };
        validate_backup_table_columns(table, PURGE_TABLE, PURGE_LABEL, PURGE_COLUMNS)?;
        map_backup_rows_by_scope(table, PURGE_LABEL, &["document_id"], validate_purge_row)
    };

    let mut rows = read_rows(current)?;
    for (key, restored_row) in read_rows(restored)?.into_entries() {
        let Some(current_row) = rows.get(&key) else {
            rows.insert(
                key,
                project_backup_row(&template.columns, &restored_row, None),
            );
            continue;
        };
        let current_org = require_string(current_row, "organization_id", PURGE_LABEL)?;
        let current_doc_hash = require_hash(current_row, "document_manifest_hash", PURGE_LABEL)?;
        let current_purge_hash = require_hash(current_row, "purge_event_hash", PURGE_LABEL)?;
        let restored_org = require_string(&restored_row, "organization_id", PURGE_LABEL)?;
        let restored_doc_hash = require_hash(&restored_row, "document_manifest_hash", PURGE_LABEL)?;
        let restored_purge_hash = require_hash(&restored_row, "purge_event_hash", PURGE_LABEL)?;
        if decide_document_purge_checkpoint_transition(
            Some(DocumentPurgeCheckpointRef {
                organization_id: current_org,
                document_manifest_hash: current_doc_hash,
                purge_event_hash: current_purge_hash,
            }),
            DocumentPurgeCheckpointRef {
                organization_id: restored_org,
                document_manifest_hash: restored_doc_hash,
                purge_event_hash: restored_purge_hash,
            },
        ) == DocumentPurgeCheckpointDecision::Equivocation
        {
            let conflict = DocumentPurgeConflict {
                document_id: require_string(current_row, "document_id", PURGE_LABEL)?.to_owned(),
                organization_id: current_org.to_owned(),
                current_document_manifest_hash: current_doc_hash.to_owned(),
                current_purge_event_hash: current_purge_hash.to_owned(),
                restored_document_manifest_hash: restored_doc_hash.to_owned(),
                restored_purge_event_hash: restored_purge_hash.to_owned(),
            };
            return Err(BackupError::PurgeConflict(Box::new(conflict)));
        }
    }

    Ok(Some(BackupTable {
        name: template.name.clone(),
        sql: template.sql.clone(),
        columns: template.columns.clone(),
        rows: rows.into_rows(),
    }))
}

fn opt_canonical_str(value: Option<&str>) -> CanonicalJson<'_> {
    value.map_or(CanonicalJson::Null, CanonicalJson::from)
}

/// Derives the deterministic `incident_v1_<sha256>` identifier matching
/// `securityIncidentPersistence.ts` and `securityIncidentBackupValidation.ts`.
#[must_use]
pub fn derive_security_incident_id(
    trust_domain: Option<&str>,
    code: &str,
    operation: &str,
    object_kind: &str,
    object_id: Option<&str>,
    organization_id: Option<&str>,
    canonical_evidence_hashes_json: &str,
) -> String {
    let tuple = CanonicalJson::Array(vec![
        opt_canonical_str(trust_domain),
        CanonicalJson::from(code),
        CanonicalJson::from(operation),
        CanonicalJson::from(object_kind),
        opt_canonical_str(object_id),
        opt_canonical_str(organization_id),
        CanonicalJson::from(canonical_evidence_hashes_json),
    ]);
    let digest = sha256_bytes(tuple.to_canonical_string().as_bytes());
    format!("incident_v1_{}", hex_lower(&digest))
}

/// Validates canonical `evidence_hashes` JSON and `incident_v1_<sha256>`
/// identity binding for one `security_incidents` backup row.
///
/// # Errors
///
/// Returns [`BackupError::Invalid`] if `evidence_hashes` is not a canonical
/// `Record<string, string>` or `id` does not match the hashed identity tuple.
pub fn validate_security_incident_identity(row: &BackupRow) -> Result<(), BackupError> {
    let evidence = require_string(row, "evidence_hashes", INCIDENT_LABEL)?;
    let parsed = parse_canonical_json(evidence).map_err(|_| {
        BackupError::invalid("Security incident backup has invalid evidence hashes")
    })?;
    let Some(object) = parsed.as_object() else {
        return Err(BackupError::invalid(
            "Security incident backup has invalid evidence hashes",
        ));
    };
    for (key, value) in object.entries() {
        if key.is_empty() || value.as_str().is_none() {
            return Err(BackupError::invalid(
                "Security incident backup has invalid evidence hashes",
            ));
        }
    }
    if parsed.to_canonical_string() != evidence {
        return Err(BackupError::invalid(
            "Security incident backup has invalid evidence hashes",
        ));
    }

    let opt_str_col = |col: &str| -> Result<Option<&str>, BackupError> {
        match row.get(col) {
            None | Some(BackupSqlValue::Null) => Ok(None),
            Some(BackupSqlValue::String(text)) => Ok(Some(text.as_str())),
            Some(BackupSqlValue::Number(_)) => Err(BackupError::invalid(
                "Security incident backup id does not match its evidence",
            )),
        }
    };
    let req_str_col = |col: &str| -> Result<&str, BackupError> {
        match row.get(col) {
            Some(BackupSqlValue::String(text)) => Ok(text.as_str()),
            _ => Err(BackupError::invalid(
                "Security incident backup id does not match its evidence",
            )),
        }
    };
    let expected_id = derive_security_incident_id(
        opt_str_col("trust_domain")?,
        req_str_col("code")?,
        req_str_col("operation")?,
        req_str_col("object_kind")?,
        opt_str_col("object_id")?,
        opt_str_col("organization_id")?,
        evidence,
    );
    if row.get("id") != Some(&BackupSqlValue::String(expected_id)) {
        return Err(BackupError::invalid(
            "Security incident backup id does not match its evidence",
        ));
    }
    Ok(())
}

/// Rejects restored `security_incidents` timestamps more than 5 minutes ahead
/// of `now_ms`.
///
/// # Errors
///
/// Returns [`BackupError::Invalid`] if any `detected_at` or `last_detected_at`
/// timestamp is malformed or too far in the future.
#[allow(clippy::cast_precision_loss)]
pub fn validate_restored_incident_times(
    rows: &[BackupRow],
    now_ms: f64,
) -> Result<(), BackupError> {
    let latest_allowed = now_ms + FUTURE_CLOCK_TOLERANCE_MS;
    for row in rows {
        for &column in &["detected_at", "last_detected_at"] {
            let timestamp = require_timestamp_ms(row, column, INCIDENT_LABEL)? as f64;
            if timestamp > latest_allowed {
                return Err(BackupError::invalid(
                    "Security incident backup observation is too far in the future",
                ));
            }
        }
    }
    Ok(())
}

/// Retains local incidents first and fills each `trust_domain` bucket up to
/// 1,000 rows ordered by descending `(last_detected_at, id)`.
///
/// # Errors
///
/// Returns [`BackupError::Invalid`] if any row is missing required string
/// columns.
pub fn retain_security_incident_rows<S: std::hash::BuildHasher>(
    rows: &[BackupRow],
    local_ids: &HashSet<String, S>,
) -> Result<Vec<BackupRow>, BackupError> {
    let mut indexed: Vec<(bool, &str, &str, Option<&str>, &BackupRow)> =
        Vec::with_capacity(rows.len());
    for row in rows {
        let id = require_string(row, "id", INCIDENT_LABEL)?;
        let last_detected_at = require_string(row, "last_detected_at", INCIDENT_LABEL)?;
        let domain = match row.get("trust_domain") {
            None | Some(BackupSqlValue::Null) => None,
            Some(_) => Some(read_incident_text(row, "trust_domain")?),
        };
        indexed.push((local_ids.contains(id), last_detected_at, id, domain, row));
    }

    tearleads_core::canonical::sort_stable_by(&mut indexed, |left, right| {
        if left.0 != right.0 {
            return if left.0 {
                Ordering::Less
            } else {
                Ordering::Greater
            };
        }
        let time_ord = compare_canonical_strings(right.1, left.1);
        if time_ord != Ordering::Equal {
            return time_ord;
        }
        compare_canonical_strings(right.2, left.2)
    });

    let mut counts: BTreeMap<String, usize> = BTreeMap::new();
    let mut kept = Vec::with_capacity(indexed.len());
    for (_, _, _, domain, row) in indexed {
        let key = domain.map_or_else(String::new, |d| format!("1:{d}"));
        let count = counts.entry(key).or_insert(0);
        *count += 1;
        if *count <= MAX_RETAINED_INCIDENTS_PER_DOMAIN {
            kept.push(row.clone());
        }
    }
    Ok(kept)
}

fn validate_incident_row(row: &BackupRow) -> Result<(), BackupError> {
    for &col in &["id", "code", "object_kind", "evidence_hashes"] {
        let _ = require_string(row, col, INCIDENT_LABEL)?;
    }
    let _ = read_incident_text(row, "operation")?;
    for &col in &["trust_domain", "object_id", "organization_id"] {
        if !matches!(row.get(col), None | Some(BackupSqlValue::Null)) {
            let _ = read_incident_text(row, col)?;
        }
    }
    for &col in &["detected_at", "last_detected_at"] {
        let _ = require_timestamp_ms(row, col, INCIDENT_LABEL)?;
        let value = require_string(row, col, INCIDENT_LABEL)?;
        if !is_canonical_iso_timestamp(value) {
            return Err(BackupError::invalid(format!(
                "Security incident backup has a non-canonical {col}"
            )));
        }
    }
    let detected = require_string(row, "detected_at", INCIDENT_LABEL)?;
    let last_detected = require_string(row, "last_detected_at", INCIDENT_LABEL)?;
    if compare_canonical_strings(detected, last_detected) == Ordering::Greater {
        return Err(BackupError::invalid(
            "Security incident backup observation times are reversed",
        ));
    }
    let _ = require_positive_integer(row, "occurrence_count", INCIDENT_LABEL)?;
    Ok(())
}

/// Monotonically merges `security_incidents` tables, validating observation
/// timestamps, canonical evidence hashes, `incident_v1_<sha256>` identities,
/// and per-domain retention bounds.
///
/// # Errors
///
/// Returns [`BackupError::Invalid`] on malformed data, identity conflict,
/// forged evidence hash/ID, or future-dated restored observations.
#[allow(clippy::cast_precision_loss)]
pub fn merge_security_incidents(
    current: Option<&BackupTable>,
    restored: Option<&BackupTable>,
    now_ms: f64,
) -> Result<Option<BackupTable>, BackupError> {
    let Some(template) = current.or(restored) else {
        return Ok(None);
    };
    let read_rows = |table: Option<&BackupTable>| -> Result<ScopeRowMap, BackupError> {
        let Some(table) = table else {
            return Ok(ScopeRowMap::default());
        };
        validate_backup_table_columns(table, INCIDENT_TABLE, INCIDENT_LABEL, INCIDENT_COLUMNS)?;
        map_backup_rows_by_scope(table, INCIDENT_LABEL, &["id"], validate_incident_row)
    };

    let mut rows = read_rows(current)?;
    for (key, restored_row) in read_rows(restored)?.into_entries() {
        let Some(current_row) = rows.get(&key).cloned() else {
            rows.insert(
                key,
                project_backup_row(&template.columns, &restored_row, None),
            );
            continue;
        };
        let disagrees = INCIDENT_IDENTITY_COLUMNS
            .iter()
            .any(|&col| current_row.get(col) != restored_row.get(col));
        if disagrees {
            return Err(BackupError::invalid(
                "Backup conflicts with security incident",
            ));
        }

        let current_det_ms = require_timestamp_ms(&current_row, "detected_at", INCIDENT_LABEL)?;
        let restored_det_ms = require_timestamp_ms(&restored_row, "detected_at", INCIDENT_LABEL)?;
        let min_detected = if current_det_ms <= restored_det_ms {
            require_string(&current_row, "detected_at", INCIDENT_LABEL)?.to_owned()
        } else {
            require_string(&restored_row, "detected_at", INCIDENT_LABEL)?.to_owned()
        };

        let current_last_ms =
            require_timestamp_ms(&current_row, "last_detected_at", INCIDENT_LABEL)?;
        let restored_last_ms =
            require_timestamp_ms(&restored_row, "last_detected_at", INCIDENT_LABEL)?;
        let max_last_detected = if current_last_ms >= restored_last_ms {
            require_string(&current_row, "last_detected_at", INCIDENT_LABEL)?.to_owned()
        } else {
            require_string(&restored_row, "last_detected_at", INCIDENT_LABEL)?.to_owned()
        };

        let max_count =
            require_positive_integer(&current_row, "occurrence_count", INCIDENT_LABEL)?.max(
                require_positive_integer(&restored_row, "occurrence_count", INCIDENT_LABEL)?,
            );

        let mut merged_row = current_row;
        merged_row.set("detected_at", BackupSqlValue::String(min_detected));
        merged_row.set(
            "last_detected_at",
            BackupSqlValue::String(max_last_detected),
        );
        merged_row.set("occurrence_count", BackupSqlValue::Number(max_count as f64));
        rows.insert(
            key,
            project_backup_row(&template.columns, &merged_row, Some(&restored_row)),
        );
    }

    if let Some(restored_table) = restored {
        validate_restored_incident_times(&restored_table.rows, now_ms)?;
    }

    let merged_rows = rows.into_rows();
    for row in &merged_rows {
        validate_security_incident_identity(row)?;
    }

    let mut local_ids = HashSet::new();
    if let Some(current_table) = current {
        for row in &current_table.rows {
            local_ids.insert(require_string(row, "id", INCIDENT_LABEL)?.to_owned());
        }
    }
    let retained = retain_security_incident_rows(&merged_rows, &local_ids)?;

    Ok(Some(BackupTable {
        name: template.name.clone(),
        sql: template.sql.clone(),
        columns: template.columns.clone(),
        rows: retained,
    }))
}
