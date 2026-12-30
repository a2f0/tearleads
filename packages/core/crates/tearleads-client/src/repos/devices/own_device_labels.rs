//! Device-local SQLite cache for decrypted labels and descriptors of the
//! signed-in user's own `UserDeviceState` chain (`own_device_labels`).

use tearleads_core::canonical::{CanonicalJson, StringMap, parse_canonical_json};

use crate::ports::{SqlRow, SqlValue, StoragePort};

use super::{RepoError, RowReader, exec_sql, opt_text_bind, run_in_savepoint};

/// One cached own-device label/descriptor entry decrypted from `UserDeviceState`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct OwnDeviceLabelRecord {
    /// Canonical API origin / identity trust domain.
    pub identity_trust_domain: String,
    /// Authenticated user ID owning the device chain.
    pub user_id: String,
    /// Canonical lowercase 36-character device UUID.
    pub device_id: String,
    /// Decrypted user-assigned device label, if set.
    pub label: Option<String>,
    /// Decrypted canonical `UserDeviceDescriptor` JSON, if set.
    pub descriptor_json: Option<String>,
    /// ISO-8601 timestamp when this entry was cached.
    pub updated_at: String,
}

fn decode_row(row: &SqlRow) -> Result<OwnDeviceLabelRecord, RepoError> {
    let mut r = RowReader::new(row, "own_device_labels");
    let identity_trust_domain = r.req_text("identity_trust_domain");
    let user_id = r.req_text("user_id");
    let device_id = r.req_text("device_id");
    let label = r.opt_text("label");
    let descriptor_json = r.opt_text("descriptor_json");
    let updated_at = r.req_text("updated_at");
    r.finish(OwnDeviceLabelRecord {
        identity_trust_domain,
        user_id,
        device_id,
        label,
        descriptor_json,
        updated_at,
    })
}

/// Replaces all cached own-device label/descriptor entries for
/// `(identity_trust_domain, user_id)` atomically from an authoritative chain
/// head or device list, removing cleared labels and revoked/removed devices.
///
/// # Errors
/// Returns [`RepoError::Storage`].
pub fn replace_own_device_labels<S: StoragePort + ?Sized>(
    storage: &mut S,
    identity_trust_domain: &str,
    user_id: &str,
    records: &[OwnDeviceLabelRecord],
) -> Result<(), RepoError> {
    if identity_trust_domain.is_empty() || user_id.is_empty() {
        return Ok(());
    }
    run_in_savepoint(storage, "replace_own_device_labels", |tx| {
        let _ = exec_sql(
            tx,
            r#"DELETE FROM "own_device_labels"
               WHERE identity_trust_domain = ?1 AND user_id = ?2"#,
            vec![
                SqlValue::Text(identity_trust_domain.to_owned()),
                SqlValue::Text(user_id.to_owned()),
            ],
        )?;
        for rec in records {
            if rec.device_id.is_empty()
                || (rec.label.is_none() && rec.descriptor_json.is_none())
                || rec.identity_trust_domain != identity_trust_domain
                || rec.user_id != user_id
            {
                continue;
            }
            let _ = exec_sql(
                tx,
                r#"INSERT OR REPLACE INTO "own_device_labels" (
                    identity_trust_domain, user_id, device_id, label, descriptor_json, updated_at
                ) VALUES (?1, ?2, ?3, ?4, ?5, ?6)"#,
                vec![
                    SqlValue::Text(rec.identity_trust_domain.clone()),
                    SqlValue::Text(rec.user_id.clone()),
                    SqlValue::Text(rec.device_id.clone()),
                    opt_text_bind(rec.label.as_deref()),
                    opt_text_bind(rec.descriptor_json.as_deref()),
                    SqlValue::Text(rec.updated_at.clone()),
                ],
            )?;
        }
        Ok(())
    })
}

/// Lists all cached own-device label records for `(identity_trust_domain, user_id)`,
/// keyed by canonical `device_id`.
///
/// # Errors
/// Returns [`RepoError::Storage`] or [`RepoError::CorruptRow`].
pub fn list_own_device_labels<S: StoragePort + ?Sized>(
    storage: &mut S,
    identity_trust_domain: &str,
    user_id: &str,
) -> Result<StringMap<OwnDeviceLabelRecord>, RepoError> {
    if identity_trust_domain.is_empty() || user_id.is_empty() {
        return Ok(StringMap::new());
    }
    let res = exec_sql(
        storage,
        r#"SELECT identity_trust_domain, user_id, device_id, label, descriptor_json, updated_at
           FROM "own_device_labels"
           WHERE identity_trust_domain = ?1 AND user_id = ?2"#,
        vec![
            SqlValue::Text(identity_trust_domain.to_owned()),
            SqlValue::Text(user_id.to_owned()),
        ],
    )?;
    let mut map = StringMap::new();
    for row in &res.rows {
        let rec = decode_row(row)?;
        let _ = map.insert(rec.device_id.clone(), rec);
    }
    Ok(map)
}

/// Formats a user-facing device label from a cached [`OwnDeviceLabelRecord`].
///
/// Prefers the explicit `label` (e.g. `"MacBook Pro"`), falling back to a clean
/// descriptor summary (e.g. `"Desktop (macOS)"` or `"Web"`).
#[must_use]
pub fn format_own_device_label(rec: &OwnDeviceLabelRecord) -> Option<String> {
    if let Some(label) = rec
        .label
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        return Some(label.to_owned());
    }
    let raw = rec.descriptor_json.as_deref()?;
    let CanonicalJson::Object(obj) = parse_canonical_json(raw).ok()? else {
        return None;
    };
    if obj
        .entries()
        .iter()
        .any(|(_, value)| value.as_str().is_none())
    {
        return None;
    }
    let platform = obj.get("platform").and_then(CanonicalJson::as_str)?;
    let nice_platform = match platform {
        "ios" => "iOS",
        "android" => "Android",
        "desktop" => "Desktop",
        "web" => "Web",
        "cli" => "CLI",
        _ => platform,
    };
    match obj.get("os").and_then(CanonicalJson::as_str) {
        Some(os) if !os.trim().is_empty() => Some(format!("{nice_platform} ({})", os.trim())),
        _ => Some(nice_platform.to_owned()),
    }
}
