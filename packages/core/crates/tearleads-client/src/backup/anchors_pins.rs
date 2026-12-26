//! Monotonic security-anchor restore merges for trusted identity pins,
//! organization founders, and principal grant retirements.

use tearleads_core::canonical::{StringMap, StringSet};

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

const ORG_IDENTITY_PIN_TABLE: &str = "organization_observed_identity_pins";
const ORG_IDENTITY_PIN_LABEL: &str = "Organization observed identity pin";
const ORG_IDENTITY_PIN_COLUMNS: &[&str] = &[
    "identity_trust_domain",
    "organization_id",
    "user_id",
    "format_version",
    "signing_suite",
    "signing_public_key",
    "signing_key_fingerprint",
    "encapsulation_suite",
    "encapsulation_public_key",
    "encapsulation_key_fingerprint",
    "first_seen_at",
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

#[inline(never)]
fn validate_identity_pin_fields(row: &BackupRow, label: &str) -> Result<(), BackupError> {
    let _ = require_string(row, "identity_trust_domain", label)?;
    let _ = require_string(row, "user_id", label)?;
    if require_positive_integer(row, "format_version", label)? != 1 {
        return Err(BackupError::invalid(format!(
            "{label} backup has an unsupported format_version value"
        )));
    }
    if require_string(row, "signing_suite", label)? != "ML-DSA-87" {
        return Err(BackupError::invalid(format!(
            "{label} backup has an unsupported signing_suite value"
        )));
    }
    if require_string(row, "encapsulation_suite", label)? != "ML-KEM-1024" {
        return Err(BackupError::invalid(format!(
            "{label} backup has an unsupported encapsulation_suite value"
        )));
    }
    let _ = require_string(row, "signing_public_key", label)?;
    let _ = require_hash(row, "signing_key_fingerprint", label)?;
    let _ = require_string(row, "encapsulation_public_key", label)?;
    let _ = require_hash(row, "encapsulation_key_fingerprint", label)?;
    let _ = require_timestamp_ms(row, "first_seen_at", label)?;
    Ok(())
}

fn validate_identity_pin_row(row: &BackupRow) -> Result<(), BackupError> {
    validate_identity_pin_fields(row, IDENTITY_PIN_LABEL)?;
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

fn validate_org_identity_pin_row(row: &BackupRow) -> Result<(), BackupError> {
    let _ = require_string(row, "organization_id", ORG_IDENTITY_PIN_LABEL)?;
    validate_identity_pin_fields(row, ORG_IDENTITY_PIN_LABEL)
}

#[inline(never)]
fn read_scoped_pin_rows(
    table: Option<&BackupTable>,
    table_name: &str,
    label: &str,
    columns: &[&str],
    key_columns: &[&str],
    validate: fn(&BackupRow) -> Result<(), BackupError>,
) -> Result<ScopeRowMap, BackupError> {
    let Some(table) = table else {
        return Ok(ScopeRowMap::default());
    };
    validate_backup_table_columns(table, table_name, label, columns)?;
    map_backup_rows_by_scope(table, label, key_columns, validate)
}

#[inline(never)]
fn ensure_immutable_pin_match(
    a: &BackupRow,
    b: &BackupRow,
    conflict_prefix: &str,
) -> Result<(), BackupError> {
    let changed: Vec<&str> = IDENTITY_PIN_IMMUTABLE
        .iter()
        .copied()
        .filter(|&col| a.get(col) != b.get(col))
        .collect();
    if !changed.is_empty() {
        return Err(BackupError::invalid(format!(
            "{conflict_prefix} ({})",
            changed.join(", ")
        )));
    }
    Ok(())
}

#[inline(never)]
fn bind_unique_signing_key(
    seen: &mut StringMap<String>,
    composite: String,
    user_id: &str,
    conflict_msg: &str,
) -> Result<(), BackupError> {
    if let Some(bound) = seen.get(composite.as_str())
        && bound != user_id
    {
        return Err(BackupError::invalid(conflict_msg.to_owned()));
    }
    let _ = seen.insert(composite, user_id.to_owned());
    Ok(())
}

/// Merges `trusted_user_identity_pins` without changing pinned keys, enforcing
/// one user per signing key per trust domain. Provenance stays what this device
/// established (backup-only rows become `observed`), and a verified local `link`
/// or `self` pin supersedes a conflicting backup `observed` row for the same user
/// or signing key.
///
/// # Errors
/// Returns [`BackupError::Invalid`] on malformed data, identity pin conflict,
/// or cross-user signing key binding conflict.
#[inline(never)]
pub fn merge_trusted_identity_pins(
    current: Option<&BackupTable>,
    restored: Option<&BackupTable>,
) -> Result<Option<BackupTable>, BackupError> {
    let Some(template) = current.or(restored) else {
        return Ok(None);
    };
    let read_rows = |table| {
        read_scoped_pin_rows(
            table,
            IDENTITY_PIN_TABLE,
            IDENTITY_PIN_LABEL,
            IDENTITY_PIN_COLUMNS,
            &["identity_trust_domain", "user_id"],
            validate_identity_pin_row,
        )
    };

    let mut current_rows = read_rows(current)?;
    let mut verified_keys = StringSet::new();
    for row in current_rows.values() {
        if matches!(col_str(row, "provenance"), "link" | "self") {
            let _ = verified_keys.insert(format!(
                "{}\0{}",
                col_str(row, "identity_trust_domain"),
                col_str(row, "signing_key_fingerprint")
            ));
        }
    }
    for (key, restored_row) in read_rows(restored)?.into_entries() {
        let restored_observed = col_str(&restored_row, "provenance") == FROM_A_FILE;
        let domain = col_str(&restored_row, "identity_trust_domain");
        let signing_key = col_str(&restored_row, "signing_key_fingerprint");
        if let Some(current_row) = current_rows.get(&key) {
            if restored_observed && matches!(col_str(current_row, "provenance"), "link" | "self") {
                continue;
            }
            ensure_immutable_pin_match(
                current_row,
                &restored_row,
                "Backup conflicts with a trusted identity pin",
            )?;
        } else if !(restored_observed
            && verified_keys.contains(&format!("{domain}\0{signing_key}")))
        {
            let mut row = project_backup_row(&template.columns, &restored_row, None);
            row.set("provenance", BackupSqlValue::String(FROM_A_FILE.to_owned()));
            current_rows.insert(key, row);
        }
    }

    let mut user_by_signing_key: StringMap<String> = StringMap::new();
    for row in current_rows.values() {
        let domain = col_str(row, "identity_trust_domain");
        let signing_key = col_str(row, "signing_key_fingerprint");
        let user_id = col_str(row, "user_id");
        bind_unique_signing_key(
            &mut user_by_signing_key,
            format!("{domain}\0{signing_key}"),
            user_id,
            &format!("Backup conflicts with a trusted identity pin (user_id) in {domain}"),
        )?;
    }

    Ok(Some(BackupTable {
        name: template.name.clone(),
        sql: template.sql.clone(),
        columns: template.columns.clone(),
        rows: current_rows.into_rows(),
    }))
}

fn col_str<'a>(row: &'a BackupRow, col: &str) -> &'a str {
    match row.get(col) {
        Some(BackupSqlValue::String(s)) => s.as_str(),
        _ => "",
    }
}

/// Returns `true` when `row` is superseded by a verified (`link`/`self`) pin in `global`.
fn org_pin_superseded_by_global(
    global: Option<&BackupTable>,
    row: &BackupRow,
    check_conflicts: bool,
) -> Result<bool, BackupError> {
    let Some(global) = global else {
        return Ok(false);
    };
    let (domain, user_id, signing_key) = (
        col_str(row, "identity_trust_domain"),
        col_str(row, "user_id"),
        col_str(row, "signing_key_fingerprint"),
    );
    for g_row in &global.rows {
        if col_str(g_row, "identity_trust_domain") != domain {
            continue;
        }
        let g_uid = col_str(g_row, "user_id");
        let g_key = col_str(g_row, "signing_key_fingerprint");
        let g_verified = matches!(col_str(g_row, "provenance"), "link" | "self");
        if g_uid == user_id {
            if g_verified {
                return Ok(true);
            }
            if check_conflicts {
                ensure_immutable_pin_match(
                    g_row,
                    row,
                    "Backup conflicts with a trusted identity pin",
                )?;
            }
        } else if g_key == signing_key {
            if g_verified {
                return Ok(true);
            }
            if check_conflicts {
                return Err(BackupError::invalid(format!(
                    "Backup conflicts with a trusted identity pin (user_id) in {domain}"
                )));
            }
        }
    }
    Ok(false)
}

/// Monotonically merges `organization_observed_identity_pins` per
/// `(identity_trust_domain, organization_id, user_id)`:
/// - Existing same-org rows are immutable; conflicting keys in the same org are refused.
/// - Rows superseded by a verified `link` or `self` pin in `merged_global_pins`
///   (matching either `user_id` or `signing_key_fingerprint`) are dropped so a
///   verified link always supersedes org-scoped observed guesses without blocking restore.
/// - A signing key bound to another unverified global `observed` user or within
///   the same `(domain, organization_id)` is refused.
///
/// # Errors
/// Returns [`BackupError::Invalid`] on malformed data, same-org pin conflict,
/// or cross-user signing key binding conflict.
#[inline(never)]
pub fn merge_organization_observed_identity_pins(
    current: Option<&BackupTable>,
    restored: Option<&BackupTable>,
    merged_global_pins: Option<&BackupTable>,
) -> Result<Option<BackupTable>, BackupError> {
    let Some(template) = current.or(restored) else {
        return Ok(None);
    };
    let read_rows = |table| {
        read_scoped_pin_rows(
            table,
            ORG_IDENTITY_PIN_TABLE,
            ORG_IDENTITY_PIN_LABEL,
            ORG_IDENTITY_PIN_COLUMNS,
            &["identity_trust_domain", "organization_id", "user_id"],
            validate_org_identity_pin_row,
        )
    };

    let mut current_rows = read_rows(current)?;
    for (key, restored_row) in read_rows(restored)?.into_entries() {
        if org_pin_superseded_by_global(merged_global_pins, &restored_row, false)? {
            continue;
        }
        if let Some(current_row) = current_rows.get(&key) {
            ensure_immutable_pin_match(
                current_row,
                &restored_row,
                "Backup conflicts with an organization observed identity pin",
            )?;
        } else {
            current_rows.insert(
                key,
                project_backup_row(&template.columns, &restored_row, None),
            );
        }
    }

    let mut final_rows = Vec::new();
    let mut user_by_org_signing_key: StringMap<String> = StringMap::new();
    for row in current_rows.into_rows() {
        if org_pin_superseded_by_global(merged_global_pins, &row, true)? {
            continue;
        }
        let domain = col_str(&row, "identity_trust_domain");
        let org_id = col_str(&row, "organization_id");
        let user_id = col_str(&row, "user_id");
        let signing_key = col_str(&row, "signing_key_fingerprint");
        bind_unique_signing_key(
            &mut user_by_org_signing_key,
            format!("{domain}\0{org_id}\0{signing_key}"),
            user_id,
            &format!(
                "Backup conflicts with an organization observed identity pin (user_id) in {domain}"
            ),
        )?;
        final_rows.push(row);
    }

    Ok(Some(BackupTable {
        name: template.name.clone(),
        sql: template.sql.clone(),
        columns: template.columns.clone(),
        rows: final_rows,
    }))
}

/// Monotonically merges `organization_founders`: restores may add new founder
/// pins, never erase or replace an existing one.
///
/// # Errors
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

/// Monotonically unions `principal_grant_retirements`, preserving the first local
/// observation for each `(organization_id, container_id)` retirement.
///
/// # Errors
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
