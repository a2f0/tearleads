//! Monotonic security-anchor restore merges for trusted identity pins,
//! organization founders, and principal grant retirements.

use tearleads_core::canonical::{StringMap, StringSet};

use super::BackupError;
use super::table::{
    BackupRow, BackupSqlValue, BackupTable, finish_backup_table, project_backup_row,
    read_scoped_backup_rows, require_hash, require_positive_integer, require_string,
    require_timestamp_ms,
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
fn composite_key(parts: &[&str]) -> String {
    let cap = parts.iter().map(|s| s.len() + 1).sum();
    let mut out = String::with_capacity(cap);
    for (i, p) in parts.iter().enumerate() {
        if i > 0 {
            out.push('\0');
        }
        out.push_str(p);
    }
    out
}

#[inline(never)]
fn unsupported_field(label: &str, field: &str) -> BackupError {
    BackupError::invalid(format!("{label} backup has an unsupported {field} value"))
}

#[inline(never)]
fn validate_identity_pin_fields(row: &BackupRow, label: &str) -> Result<(), BackupError> {
    let _ = require_string(row, "identity_trust_domain", label)?;
    let _ = require_string(row, "user_id", label)?;
    if require_positive_integer(row, "format_version", label)? != 1 {
        return Err(unsupported_field(label, "format_version"));
    }
    if require_string(row, "signing_suite", label)? != "ML-DSA-87" {
        return Err(unsupported_field(label, "signing_suite"));
    }
    if require_string(row, "encapsulation_suite", label)? != "ML-KEM-1024" {
        return Err(unsupported_field(label, "encapsulation_suite"));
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
        return Err(unsupported_field(IDENTITY_PIN_LABEL, "provenance"));
    }
    Ok(())
}

fn validate_org_identity_pin_row(row: &BackupRow) -> Result<(), BackupError> {
    let _ = require_string(row, "organization_id", ORG_IDENTITY_PIN_LABEL)?;
    validate_identity_pin_fields(row, ORG_IDENTITY_PIN_LABEL)
}

fn validate_founder_row(row: &BackupRow) -> Result<(), BackupError> {
    for &col in FOUNDER_COLUMNS {
        let _ = require_string(row, col, FOUNDER_LABEL)?;
    }
    Ok(())
}

fn validate_retirement_row(row: &BackupRow) -> Result<(), BackupError> {
    for &col in &["organization_id", "container_id", "principal_id"] {
        let _ = require_string(row, col, RETIREMENT_LABEL)?;
    }
    let _ = require_hash(row, "policy_state_hash", RETIREMENT_LABEL)?;
    Ok(())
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
        read_scoped_backup_rows(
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
            let _ = verified_keys.insert(composite_key(&[
                col_str(row, "identity_trust_domain"),
                col_str(row, "signing_key_fingerprint"),
            ]));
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
            && verified_keys.contains(&composite_key(&[domain, signing_key])))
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
            composite_key(&[domain, signing_key]),
            user_id,
            &format!("Backup conflicts with a trusted identity pin (user_id) in {domain}"),
        )?;
    }

    Ok(Some(finish_backup_table(
        template,
        current_rows.into_rows(),
    )))
}

fn col_str<'a>(row: &'a BackupRow, col: &str) -> &'a str {
    match row.get(col) {
        Some(BackupSqlValue::String(s)) => s.as_str(),
        _ => "",
    }
}

#[derive(Clone, Copy)]
enum GlobalConflictScope<'a> {
    All,
    Restored(Option<&'a BackupTable>),
}

/// Returns `true` when `row` is superseded by a verified (`link`/`self`) pin in `global`.
/// `scope` selects whether all unverified (`observed`) global rows conflict or only
/// those also present in the restored global table.
#[inline(never)]
fn org_pin_superseded_by_global(
    global: Option<&BackupTable>,
    row: &BackupRow,
    scope: GlobalConflictScope<'_>,
) -> Result<bool, BackupError> {
    let Some(global) = global else {
        return Ok(false);
    };
    let (domain, user_id, signing_key) = (
        col_str(row, "identity_trust_domain"),
        col_str(row, "user_id"),
        col_str(row, "signing_key_fingerprint"),
    );
    let mut deferred_conflict: Option<BackupError> = None;
    for g_row in &global.rows {
        if col_str(g_row, "identity_trust_domain") != domain {
            continue;
        }
        let g_uid = col_str(g_row, "user_id");
        let g_key = col_str(g_row, "signing_key_fingerprint");
        let g_verified = matches!(col_str(g_row, "provenance"), "link" | "self");
        if g_uid != user_id && g_key != signing_key {
            continue;
        }
        if g_verified {
            return Ok(true);
        }
        if deferred_conflict.is_some() {
            continue;
        }
        let check = match scope {
            GlobalConflictScope::All => true,
            GlobalConflictScope::Restored(Some(tbl)) => tbl.rows.iter().any(|r| {
                col_str(r, "identity_trust_domain") == domain && col_str(r, "user_id") == g_uid
            }),
            GlobalConflictScope::Restored(None) => false,
        };
        if !check {
            continue;
        }
        if g_uid == user_id {
            if let Err(err) = ensure_immutable_pin_match(
                g_row,
                row,
                "Backup conflicts with a trusted identity pin",
            ) {
                deferred_conflict = Some(err);
            }
        } else {
            deferred_conflict = Some(BackupError::invalid(format!(
                "Backup conflicts with a trusted identity pin (user_id) in {domain}"
            )));
        }
    }
    if let Some(err) = deferred_conflict {
        return Err(err);
    }
    Ok(false)
}

/// Monotonically merges `organization_observed_identity_pins` per
/// `(identity_trust_domain, organization_id, user_id)`: existing same-org rows
/// are immutable; rows superseded by a verified `link`/`self` global pin are
/// dropped; conflicts against backup-supplied or global `observed` rows are
/// refused without bricking unrelated restores on pre-existing local conflicts;
/// signing keys stay unique per `(domain, organization_id)`.
///
/// # Errors
/// Returns [`BackupError::Invalid`] on malformed data, pin conflict, or key reuse.
#[inline(never)]
pub fn merge_organization_observed_identity_pins(
    current: Option<&BackupTable>,
    restored: Option<&BackupTable>,
    merged_global_pins: Option<&BackupTable>,
    restored_global_pins: Option<&BackupTable>,
) -> Result<Option<BackupTable>, BackupError> {
    let Some(template) = current.or(restored) else {
        return Ok(None);
    };
    let read_rows = |table| {
        read_scoped_backup_rows(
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
        if org_pin_superseded_by_global(
            merged_global_pins,
            &restored_row,
            GlobalConflictScope::All,
        )? {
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
        if org_pin_superseded_by_global(
            merged_global_pins,
            &row,
            GlobalConflictScope::Restored(restored_global_pins),
        )? {
            continue;
        }
        let domain = col_str(&row, "identity_trust_domain");
        let org_id = col_str(&row, "organization_id");
        let user_id = col_str(&row, "user_id");
        let signing_key = col_str(&row, "signing_key_fingerprint");
        bind_unique_signing_key(
            &mut user_by_org_signing_key,
            composite_key(&[domain, org_id, signing_key]),
            user_id,
            &format!(
                "Backup conflicts with an organization observed identity pin (user_id) in {domain}"
            ),
        )?;
        final_rows.push(row);
    }

    Ok(Some(finish_backup_table(template, final_rows)))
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
    let read_rows = |table| {
        read_scoped_backup_rows(
            table,
            FOUNDER_TABLE,
            FOUNDER_LABEL,
            FOUNDER_COLUMNS,
            &["organization_id"],
            validate_founder_row,
        )
    };
    let mut rows = read_rows(current)?;
    for (key, restored_row) in read_rows(restored)?.into_entries() {
        if let Some(current_row) = rows.get(&key) {
            for &col in FOUNDER_COLUMNS {
                if col_str(current_row, col) != col_str(&restored_row, col) {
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

    Ok(Some(finish_backup_table(template, rows.into_rows())))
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
    let read_rows = |table| {
        read_scoped_backup_rows(
            table,
            RETIREMENT_TABLE,
            RETIREMENT_LABEL,
            RETIREMENT_COLUMNS,
            &["organization_id", "container_id"],
            validate_retirement_row,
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

    Ok(Some(finish_backup_table(template, rows.into_rows())))
}
