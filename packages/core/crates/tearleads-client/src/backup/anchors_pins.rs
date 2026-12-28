//! Monotonic security-anchor restore merges for trusted identity pins,
//! organization founders, and principal grant retirements.

use tearleads_core::canonical::{StringMap, StringSet};

use crate::repos::identity_pins::IdentityPinProvenance;
use crate::repos::org_identity_pins::{
    GlobalPinCandidateMatch, OrgPinGlobalCheckState, step_org_pin_global_check,
};

use super::BackupError;
pub use super::anchors_org::{merge_organization_founders, merge_principal_grant_retirements};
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
    for col in ["identity_trust_domain", "user_id"] {
        let _ = require_string(row, col, label)?;
    }
    if require_positive_integer(row, "format_version", label)? != 1 {
        return Err(unsupported_field(label, "format_version"));
    }
    for (col, expected) in [
        ("signing_suite", "ML-DSA-87"),
        ("encapsulation_suite", "ML-KEM-1024"),
    ] {
        if require_string(row, col, label)? != expected {
            return Err(unsupported_field(label, col));
        }
    }
    for (pk, fp) in [
        ("signing_public_key", "signing_key_fingerprint"),
        ("encapsulation_public_key", "encapsulation_key_fingerprint"),
    ] {
        let _ = require_string(row, pk, label)?;
        let _ = require_hash(row, fp, label)?;
    }
    let _ = require_timestamp_ms(row, "first_seen_at", label)?;
    Ok(())
}

fn validate_identity_pin_row(row: &BackupRow) -> Result<(), BackupError> {
    validate_identity_pin_fields(row, IDENTITY_PIN_LABEL)?;
    if IdentityPinProvenance::parse(require_string(row, "provenance", IDENTITY_PIN_LABEL)?)
        .is_none()
    {
        return Err(unsupported_field(IDENTITY_PIN_LABEL, "provenance"));
    }
    Ok(())
}

fn validate_org_identity_pin_row(row: &BackupRow) -> Result<(), BackupError> {
    let _ = require_string(row, "organization_id", ORG_IDENTITY_PIN_LABEL)?;
    validate_identity_pin_fields(row, ORG_IDENTITY_PIN_LABEL)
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

pub(super) fn col_str<'a>(row: &'a BackupRow, col: &str) -> &'a str {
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
    let mut state = OrgPinGlobalCheckState::NotSuperseded;
    let mut deferred_conflict: Option<BackupError> = None;
    for g_row in &global.rows {
        if col_str(g_row, "identity_trust_domain") != domain {
            continue;
        }
        let g_uid = col_str(g_row, "user_id");
        let (same_user, same_signing_key) = (
            g_uid == user_id,
            col_str(g_row, "signing_key_fingerprint") == signing_key,
        );
        if !same_user && !same_signing_key {
            continue;
        }
        let global_provenance = IdentityPinProvenance::parse(col_str(g_row, "provenance"))
            .unwrap_or(IdentityPinProvenance::Observed);
        let in_conflict_scope = match scope {
            GlobalConflictScope::All => true,
            GlobalConflictScope::Restored(Some(tbl)) => tbl.rows.iter().any(|r| {
                col_str(r, "identity_trust_domain") == domain && col_str(r, "user_id") == g_uid
            }),
            GlobalConflictScope::Restored(None) => false,
        };
        let same_user_err = (global_provenance == IdentityPinProvenance::Observed
            && same_user
            && in_conflict_scope
            && deferred_conflict.is_none())
        .then(|| {
            ensure_immutable_pin_match(g_row, row, "Backup conflicts with a trusted identity pin")
                .err()
        })
        .flatten();
        state = step_org_pin_global_check(
            state,
            GlobalPinCandidateMatch {
                same_domain: true,
                same_user,
                same_signing_key,
                global_provenance,
                in_conflict_scope,
                keys_match: same_user_err.is_none(),
            },
        );
        match state {
            OrgPinGlobalCheckState::Superseded => return Ok(true),
            OrgPinGlobalCheckState::DeferredSameUserConflict if deferred_conflict.is_none() => {
                deferred_conflict = same_user_err;
            }
            OrgPinGlobalCheckState::DeferredSigningKeyConflict if deferred_conflict.is_none() => {
                deferred_conflict = Some(BackupError::invalid(format!(
                    "Backup conflicts with a trusted identity pin (user_id) in {domain}"
                )));
            }
            _ => {}
        }
    }
    match state {
        OrgPinGlobalCheckState::Superseded => Ok(true),
        OrgPinGlobalCheckState::NotSuperseded => Ok(false),
        OrgPinGlobalCheckState::DeferredSameUserConflict
        | OrgPinGlobalCheckState::DeferredSigningKeyConflict => Err(deferred_conflict
            .unwrap_or_else(|| {
                BackupError::invalid("Backup conflicts with a trusted identity pin")
            })),
    }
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
