//! Monotonic security-anchor restore merges for trusted identity pins,
//! organization founders, and principal grant retirements.

use tearleads_core::canonical::StringMap;

use super::BackupError;
use super::table::{
    BackupRow, BackupSqlValue, BackupTable, ScopeRowMap, map_backup_rows_by_scope,
    project_backup_row, require_hash, require_positive_integer, require_string,
    require_timestamp_ms, validate_backup_table_columns,
};

const IDENTITY_PIN_TABLE: &str = "trusted_user_identity_pins";
const IDENTITY_PIN_LABEL: &str = "Trusted identity pin";
const IDENTITY_PIN_IMMUTABLE: &[&str] = &[
    "format_version",
    "signing_suite",
    "signing_public_key",
    "signing_key_fingerprint",
    "encapsulation_suite",
    "encapsulation_public_key",
    "encapsulation_key_fingerprint",
];
const IDENTITY_PIN_COLUMNS: &[&str] = &[
    "identity_trust_domain",
    "user_id",
    "format_version",
    "signing_suite",
    "signing_public_key",
    "signing_key_fingerprint",
    "encapsulation_suite",
    "encapsulation_public_key",
    "encapsulation_key_fingerprint",
    "first_seen_at",
    "provenance",
];

const FOUNDER_TABLE: &str = "organization_founders";
const FOUNDER_LABEL: &str = "Organization founder";
const FOUNDER_COLUMNS: &[&str] = &[
    "organization_id",
    "user_id",
    "signing_key_fingerprint",
    "genesis_state_hash",
];

const RETIREMENT_TABLE: &str = "principal_grant_retirements";
const RETIREMENT_LABEL: &str = "Principal grant retirement";
const RETIREMENT_COLUMNS: &[&str] = &[
    "organization_id",
    "container_id",
    "principal_id",
    "policy_state_hash",
];

/// How this device treats a person it knows only from a file: as one that a server
/// named. Nobody has checked their keys here.
const FROM_A_FILE: &str = "observed";

fn validate_identity_pin_row(row: &BackupRow) -> Result<(), BackupError> {
    let _ = require_string(row, "identity_trust_domain", IDENTITY_PIN_LABEL)?;
    let _ = require_string(row, "user_id", IDENTITY_PIN_LABEL)?;
    if require_positive_integer(row, "format_version", IDENTITY_PIN_LABEL)? != 1 {
        return Err(BackupError::invalid(
            "Trusted identity pin backup has an unsupported format_version value",
        ));
    }
    if require_string(row, "signing_suite", IDENTITY_PIN_LABEL)? != "ML-DSA-87" {
        return Err(BackupError::invalid(
            "Trusted identity pin backup has an unsupported signing_suite value",
        ));
    }
    if require_string(row, "encapsulation_suite", IDENTITY_PIN_LABEL)? != "ML-KEM-1024" {
        return Err(BackupError::invalid(
            "Trusted identity pin backup has an unsupported encapsulation_suite value",
        ));
    }
    let _ = require_string(row, "signing_public_key", IDENTITY_PIN_LABEL)?;
    let _ = require_hash(row, "signing_key_fingerprint", IDENTITY_PIN_LABEL)?;
    let _ = require_string(row, "encapsulation_public_key", IDENTITY_PIN_LABEL)?;
    let _ = require_hash(row, "encapsulation_key_fingerprint", IDENTITY_PIN_LABEL)?;
    let _ = require_timestamp_ms(row, "first_seen_at", IDENTITY_PIN_LABEL)?;
    if !["observed", "link", "self"].contains(&require_string(
        row,
        "provenance",
        IDENTITY_PIN_LABEL,
    )?) {
        return Err(BackupError::invalid(
            "Trusted identity pin backup has an unsupported provenance value",
        ));
    }
    Ok(())
}

/// Merges `trusted_user_identity_pins` tables without changing pinned keys,
/// enforcing one user per signing key per trust domain.
///
/// How a pin was established is what this device did itself: it holds the keys, or it
/// checked an identity link. A file proves neither, and `self` decides which root
/// folder is the user's. So a pin keeps its provenance, whatever the file says, and one
/// that only the file has becomes `observed`.
///
/// # Errors
///
/// Returns [`BackupError::Invalid`] on malformed data, identity pin conflict,
/// or cross-user signing key binding conflict.
pub fn merge_trusted_identity_pins(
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
        validate_backup_table_columns(
            table,
            IDENTITY_PIN_TABLE,
            IDENTITY_PIN_LABEL,
            IDENTITY_PIN_COLUMNS,
        )?;
        map_backup_rows_by_scope(
            table,
            IDENTITY_PIN_LABEL,
            &["identity_trust_domain", "user_id"],
            validate_identity_pin_row,
        )
    };

    let mut current_rows = read_rows(current)?;
    for (key, restored_row) in read_rows(restored)?.into_entries() {
        if let Some(current_row) = current_rows.get(&key) {
            let changed: Vec<&str> = IDENTITY_PIN_IMMUTABLE
                .iter()
                .copied()
                .filter(|&col| current_row.get(col) != restored_row.get(col))
                .collect();
            if !changed.is_empty() {
                return Err(BackupError::invalid(format!(
                    "Backup conflicts with a trusted identity pin ({})",
                    changed.join(", ")
                )));
            }
        } else {
            let mut row = project_backup_row(&template.columns, &restored_row, None);
            row.set("provenance", BackupSqlValue::String(FROM_A_FILE.to_owned()));
            current_rows.insert(key, row);
        }
    }

    let mut user_by_signing_key: StringMap<String> = StringMap::new();
    for row in current_rows.values() {
        let domain = require_string(row, "identity_trust_domain", IDENTITY_PIN_LABEL)?;
        let signing_key = require_hash(row, "signing_key_fingerprint", IDENTITY_PIN_LABEL)?;
        let user_id = require_string(row, "user_id", IDENTITY_PIN_LABEL)?;
        let composite = format!("{domain}\0{signing_key}");
        if let Some(bound) = user_by_signing_key.get(composite.as_str())
            && bound != user_id
        {
            return Err(BackupError::invalid(format!(
                "Backup conflicts with a trusted identity pin (user_id) in {domain}"
            )));
        }
        let _ = user_by_signing_key.insert(composite, user_id.to_owned());
    }

    Ok(Some(BackupTable {
        name: template.name.clone(),
        sql: template.sql.clone(),
        columns: template.columns.clone(),
        rows: current_rows.into_rows(),
    }))
}

/// Monotonically merges `organization_founders` tables: restores may add new
/// founder pins, never erase or replace an existing one.
///
/// # Errors
///
/// Returns [`BackupError::Invalid`] on malformed data or founder disagreement.
pub fn merge_organization_founders(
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
        validate_backup_table_columns(table, FOUNDER_TABLE, FOUNDER_LABEL, FOUNDER_COLUMNS)?;
        map_backup_rows_by_scope(table, FOUNDER_LABEL, &["organization_id"], |row| {
            for &col in FOUNDER_COLUMNS {
                let _ = require_string(row, col, FOUNDER_LABEL)?;
            }
            Ok(())
        })
    };

    let mut rows = read_rows(current)?;
    for (key, restored_row) in read_rows(restored)?.into_entries() {
        if let Some(current_row) = rows.get(&key) {
            for &col in FOUNDER_COLUMNS {
                if require_string(current_row, col, FOUNDER_LABEL)?
                    != require_string(&restored_row, col, FOUNDER_LABEL)?
                {
                    return Err(BackupError::invalid(
                        "Backup conflicts with an organization's pinned founder",
                    ));
                }
            }
        } else {
            rows.insert(
                key,
                project_backup_row(&template.columns, &restored_row, None),
            );
        }
    }

    Ok(Some(BackupTable {
        name: template.name.clone(),
        sql: template.sql.clone(),
        columns: template.columns.clone(),
        rows: rows.into_rows(),
    }))
}

/// Monotonically unions `principal_grant_retirements`, preserving the first
/// local observation when both sides record the same `(organization_id,
/// container_id)` retirement.
///
/// # Errors
///
/// Returns [`BackupError::Invalid`] on malformed columns or rows.
pub fn merge_principal_grant_retirements(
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
        validate_backup_table_columns(
            table,
            RETIREMENT_TABLE,
            RETIREMENT_LABEL,
            RETIREMENT_COLUMNS,
        )?;
        map_backup_rows_by_scope(
            table,
            RETIREMENT_LABEL,
            &["organization_id", "container_id"],
            |row| {
                for &col in &["organization_id", "container_id", "principal_id"] {
                    let _ = require_string(row, col, RETIREMENT_LABEL)?;
                }
                let _ = require_hash(row, "policy_state_hash", RETIREMENT_LABEL)?;
                Ok(())
            },
        )
    };

    let mut rows = read_rows(current)?;
    for (key, restored_row) in read_rows(restored)?.into_entries() {
        if !rows.contains_key(&key) {
            rows.insert(
                key,
                project_backup_row(&template.columns, &restored_row, None),
            );
        }
    }

    Ok(Some(BackupTable {
        name: template.name.clone(),
        sql: template.sql.clone(),
        columns: template.columns.clone(),
        rows: rows.into_rows(),
    }))
}
