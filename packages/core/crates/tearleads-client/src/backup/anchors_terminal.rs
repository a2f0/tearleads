//! Monotonic restore merges and verification for terminal security anchors:
//! `document_purge_checkpoints` and `security_incidents`.

use std::cmp::Ordering;
use std::collections::BTreeMap;
use std::fmt::Write as _;

use tearleads_core::canonical::{
    CanonicalJson, StringSet, compare_canonical_strings, parse_canonical_json,
};
use tearleads_core::hash::sha256_bytes;

use super::anchor_table::AnchorTable;
use super::table::{BackupRow, BackupSqlValue, BackupTable, is_canonical_iso_timestamp};
use super::{BackupError, DocumentPurgeConflict};
use crate::repos::checkpoints::{
    DocumentPurgeCheckpointDecision, DocumentPurgeCheckpointRef,
    decide_document_purge_checkpoint_transition,
};

const PURGES: AnchorTable = AnchorTable {
    name: "document_purge_checkpoints",
    label: "Document purge checkpoint",
    columns: &[
        "document_id",
        "organization_id",
        "document_manifest_hash",
        "purge_event_hash",
        "updated_at",
    ],
    key: &["document_id"],
    validate: |row| {
        PURGES.text(row, "document_id")?;
        read_purge(row)?;
        PURGES.time_ms(row, "updated_at")?;
        Ok(())
    },
};

const INCIDENT_IDENTITY_COLUMNS: &[&str] = &[
    "trust_domain",
    "code",
    "operation",
    "object_kind",
    "object_id",
    "organization_id",
    "evidence_hashes",
];
const INCIDENTS: AnchorTable = AnchorTable {
    name: "security_incidents",
    label: "Security incident",
    columns: &[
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
    ],
    key: &["id"],
    validate: validate_incident_row,
};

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
        _ => Err(INCIDENTS.invalid_value(column)),
    }
}

fn read_purge(row: &BackupRow) -> Result<DocumentPurgeCheckpointRef<'_>, BackupError> {
    Ok(DocumentPurgeCheckpointRef {
        organization_id: PURGES.text(row, "organization_id")?,
        document_manifest_hash: PURGES.hash(row, "document_manifest_hash")?,
        purge_event_hash: PURGES.hash(row, "purge_event_hash")?,
    })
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
    PURGES.merge(current, restored, |own, from_file| {
        let (purge, restored) = (read_purge(own)?, read_purge(from_file)?);
        if decide_document_purge_checkpoint_transition(Some(purge), restored)
            == DocumentPurgeCheckpointDecision::Equivocation
        {
            return Err(BackupError::PurgeConflict(Box::new(
                DocumentPurgeConflict {
                    document_id: PURGES.text(own, "document_id")?.to_owned(),
                    organization_id: purge.organization_id.to_owned(),
                    current_document_manifest_hash: purge.document_manifest_hash.to_owned(),
                    current_purge_event_hash: purge.purge_event_hash.to_owned(),
                    restored_document_manifest_hash: restored.document_manifest_hash.to_owned(),
                    restored_purge_event_hash: restored.purge_event_hash.to_owned(),
                },
            )));
        }
        Ok(None)
    })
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
    let evidence = INCIDENTS.text(row, "evidence_hashes")?;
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
            let timestamp = INCIDENTS.time_ms(row, column)? as f64;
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
pub fn retain_security_incident_rows(
    rows: &[BackupRow],
    local_ids: &StringSet,
) -> Result<Vec<BackupRow>, BackupError> {
    let mut indexed: Vec<(bool, &str, &str, Option<&str>, &BackupRow)> =
        Vec::with_capacity(rows.len());
    for row in rows {
        let id = INCIDENTS.text(row, "id")?;
        let last_detected_at = INCIDENTS.text(row, "last_detected_at")?;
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
        let _ = INCIDENTS.text(row, col)?;
    }
    let _ = read_incident_text(row, "operation")?;
    for &col in &["trust_domain", "object_id", "organization_id"] {
        if !matches!(row.get(col), None | Some(BackupSqlValue::Null)) {
            let _ = read_incident_text(row, col)?;
        }
    }
    for &col in &["detected_at", "last_detected_at"] {
        let _ = INCIDENTS.time_ms(row, col)?;
        let value = INCIDENTS.text(row, col)?;
        if !is_canonical_iso_timestamp(value) {
            return Err(BackupError::invalid(format!(
                "Security incident backup has a non-canonical {col}"
            )));
        }
    }
    let detected = INCIDENTS.text(row, "detected_at")?;
    let last_detected = INCIDENTS.text(row, "last_detected_at")?;
    if compare_canonical_strings(detected, last_detected) == Ordering::Greater {
        return Err(BackupError::invalid(
            "Security incident backup observation times are reversed",
        ));
    }
    let _ = INCIDENTS.positive(row, "occurrence_count")?;
    Ok(())
}

/// One incident that this device and the file both have: seen first at the earlier time,
/// last at the later one, and as often as the higher count says.
#[allow(clippy::cast_precision_loss)]
fn merge_incident(
    own: &BackupRow,
    from_file: &BackupRow,
) -> Result<Option<BackupRow>, BackupError> {
    if INCIDENT_IDENTITY_COLUMNS
        .iter()
        .any(|column| own.get(column) != from_file.get(column))
    {
        return Err(BackupError::invalid(
            "Backup conflicts with security incident",
        ));
    }
    let time = |row, column| INCIDENTS.time_ms(row, column);
    let mut merged = own.clone();
    for (column, from_file_wins) in [
        (
            "detected_at",
            time(from_file, "detected_at")? < time(own, "detected_at")?,
        ),
        (
            "last_detected_at",
            time(from_file, "last_detected_at")? > time(own, "last_detected_at")?,
        ),
    ] {
        if from_file_wins {
            let text = INCIDENTS.text(from_file, column)?.to_owned();
            merged.set(column, BackupSqlValue::String(text));
        }
    }
    let count = INCIDENTS
        .positive(own, "occurrence_count")?
        .max(INCIDENTS.positive(from_file, "occurrence_count")?);
    merged.set("occurrence_count", BackupSqlValue::Number(count as f64));
    Ok(Some(merged))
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
    let Some(mut merged) = INCIDENTS.merge(current, restored, merge_incident)? else {
        return Ok(None);
    };
    if let Some(restored_table) = restored {
        validate_restored_incident_times(&restored_table.rows, now_ms)?;
    }

    for row in &merged.rows {
        validate_security_incident_identity(row)?;
    }

    let mut local_ids = StringSet::new();
    if let Some(current_table) = current {
        for row in &current_table.rows {
            local_ids.insert_str(INCIDENTS.text(row, "id")?);
        }
    }
    merged.rows = retain_security_incident_rows(&merged.rows, &local_ids)?;
    Ok(Some(merged))
}
