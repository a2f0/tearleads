//! Unified Rust `(userId, deviceId) -> DisplayIdentity` resolver (`#4643` Phase 4a).
//!
//! Resolves organization member display names from projected bound roster
//! profiles (`organization_read_model_directory_users` joined against
//! `document_projection` and `contact_projection`) and own-device labels from
//! `own_device_labels` + `user_device_enrollments` in batched SQLite queries so
//! web, desktop, mobile, and CLI share one deterministic identity formatter.

use tearleads_core::canonical::{ArtifactSigner, StringMap, StringSet, parse_artifact_signer};
use tearleads_core::keying::container::derive_organization_roster_profile_container_system_slot;

use crate::ports::{SqlValue, StoragePort};

use super::device_enrollments::get_user_device_enrollment;
use super::own_device_labels::{format_own_device_label, list_own_device_labels};
use super::typed_places::encode_json_string_array;
use super::{RepoError, RowReader, exec_sql};

const UNTITLED_CONTACT: &str = "Untitled contact";

const ORG_DIR_DISPLAY_SQL: &str = r#"SELECT
  u.user_id,
  u.status,
  u.profile_document_id,
  dp.title,
  cp.nickname,
  cp.first_name,
  cp.last_name
FROM "organization_read_model_directory_users" u
LEFT JOIN "document_projection" dp
  ON u.profile_document_id IS NOT NULL
  AND dp.document_id = u.profile_document_id
  AND dp.document_kind = 'contact'
  AND EXISTS (
    SELECT 1 FROM "containers" c
    WHERE c.id = dp.container_id
      AND c.organization_id = ?1
      AND c.parent_id IS NULL
      AND c.system_slot = ?3
  )
LEFT JOIN "contact_projection" cp
  ON cp.local_id = dp.local_id
WHERE u.organization_id = ?1
  AND (?2 IS NULL OR u.user_id IN (SELECT value FROM json_each(?2)))
ORDER BY
  u.user_id ASC,
  (dp.local_id = ('org-profile:' || ?1 || ':' || u.user_id)) DESC,
  dp.updated_at DESC,
  dp.local_id DESC"#;

/// Query inputs for [`resolve_display_identities`].
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct DisplayIdentityQuery<'a> {
    /// Active organization ID used for roster directory and profile resolution.
    pub organization_id: Option<&'a str>,
    /// Canonical API origin / identity trust domain for own-device labels and enrollment.
    pub identity_trust_domain: Option<&'a str>,
    /// Authenticated requester user ID (sets `is_self` and scopes own-device labels).
    pub requester_user_id: Option<&'a str>,
    /// User IDs to resolve (deduplicated in input order).
    pub user_ids: &'a [String],
    /// Device IDs or signer strings (`device:<uuid>:<stateHash>` / `"root"`) to resolve.
    pub device_ids: &'a [String],
}

/// Resolved user display identity returned by [`resolve_display_identities`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ResolvedUserDisplayIdentity {
    /// Requested user ID.
    pub user_id: String,
    /// Decrypted roster-profile display name, if available locally.
    pub display_name: Option<String>,
    /// Deterministic display label (`"You"` for self, else `display_name`, else short ID).
    pub fallback_label: String,
    /// Whether `user_id` matches `requester_user_id`.
    pub is_self: bool,
    /// Organization directory status (`active`, `disabled`, etc.) when known.
    pub roster_status: Option<String>,
    /// Bound roster profile document ID when known in the org directory.
    pub profile_document_id: Option<String>,
}

/// Resolved device display identity returned by [`resolve_display_identities`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ResolvedDeviceDisplayIdentity {
    /// Requested device ID or signer string.
    pub device_id: String,
    /// Decrypted own-device label or formatted descriptor summary, if cached locally.
    pub device_label: Option<String>,
    /// Deterministic display label (`device_label`, `"Root key"`, or `"Device <shortId>"`).
    pub fallback_label: String,
    /// Whether `device_id` matches the local device's enrollment for `requester_user_id`.
    pub is_current_device: bool,
}

/// Batched user + device display identity resolution result.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct ResolvedDisplayIdentities {
    /// Resolved user entries in deduplicated input order.
    pub users: Vec<ResolvedUserDisplayIdentity>,
    /// Resolved device entries in deduplicated input order.
    pub devices: Vec<ResolvedDeviceDisplayIdentity>,
}

/// Canonical short identifier fallback (first 8 trimmed characters).
#[must_use]
pub fn short_display_id(id: &str) -> String {
    id.trim().chars().take(8).collect()
}

fn usable_display_name(raw: Option<&str>, user_id: &str) -> Option<String> {
    let trimmed = raw?.trim();
    if trimmed.is_empty()
        || trimmed == UNTITLED_CONTACT
        || trimmed == user_id
        || trimmed.eq_ignore_ascii_case("you")
    {
        return None;
    }
    Some(trimmed.to_owned())
}

struct DirDisplayEntry {
    user_id: String,
    status: String,
    profile_document_id: Option<String>,
    display_name: Option<String>,
}

#[inline(never)]
fn query_org_directory_display_entries<S: StoragePort + ?Sized>(
    storage: &mut S,
    organization_id: &str,
    filter_user_ids_json: Option<&str>,
) -> Result<Vec<DirDisplayEntry>, RepoError> {
    let filter_bind = filter_user_ids_json.map_or(SqlValue::Null, |s| SqlValue::Text(s.to_owned()));
    let roster_slot_bind =
        derive_organization_roster_profile_container_system_slot(organization_id)
            .ok()
            .map_or(SqlValue::Null, SqlValue::Text);
    let res = exec_sql(
        storage,
        ORG_DIR_DISPLAY_SQL,
        vec![
            SqlValue::Text(organization_id.to_owned()),
            filter_bind,
            roster_slot_bind,
        ],
    )?;
    // Rows arrive sorted by `(user_id ASC, is_canonical DESC, updated_at DESC, local_id DESC)`,
    // so the first usable display_name per `user_id` is the winner.
    let mut entries: Vec<DirDisplayEntry> = Vec::new();
    for raw in &res.rows {
        let mut r = RowReader::new(raw, "organization_read_model_directory_users");
        let user_id = r.req_text("user_id");
        let status = r.req_text("status");
        let profile_document_id = r.opt_text("profile_document_id");
        let title = r.opt_text("title");
        let nickname = r.opt_text("nickname");
        let first_name = r.opt_text("first_name").unwrap_or_default();
        let last_name = r.opt_text("last_name").unwrap_or_default();
        let full_name = format!("{} {}", first_name.trim(), last_name.trim());
        let display_name = usable_display_name(title.as_deref(), &user_id)
            .or_else(|| usable_display_name(nickname.as_deref(), &user_id))
            .or_else(|| usable_display_name(Some(&full_name), &user_id));
        let row = r.finish(DirDisplayEntry {
            user_id,
            status,
            profile_document_id,
            display_name,
        })?;
        if let Some(last) = entries.last_mut()
            && last.user_id == row.user_id
        {
            if last.display_name.is_none() {
                last.display_name = row.display_name;
            }
            continue;
        }
        entries.push(row);
    }
    Ok(entries)
}

/// Loads local projected roster-profile display names for every directory user
/// in `organization_id` (single batched SQLite join, zero N+1 queries).
///
/// # Errors
/// Returns [`RepoError::Storage`] or [`RepoError::CorruptRow`].
pub fn load_org_directory_display_names<S: StoragePort + ?Sized>(
    storage: &mut S,
    organization_id: &str,
) -> Result<StringMap<String>, RepoError> {
    if organization_id.is_empty() {
        return Ok(StringMap::new());
    }
    let mut out = StringMap::new();
    for entry in query_org_directory_display_entries(storage, organization_id, None)? {
        if let Some(name) = entry.display_name {
            let _ = out.insert(entry.user_id, name);
        }
    }
    Ok(out)
}

fn canonical_device_lookup_key(raw: &str) -> (Option<&str>, bool) {
    let trimmed = raw.trim();
    if trimmed == "root" {
        return (None, true);
    }
    if trimmed.is_empty() {
        return (None, false);
    }
    match parse_artifact_signer(trimmed) {
        ArtifactSigner::Device { device_id, .. } => (Some(device_id), false),
        ArtifactSigner::Root => (Some(trimmed), false),
    }
}

fn dedup_non_empty(ids: &[String]) -> Vec<String> {
    let mut out = Vec::new();
    let mut seen = StringSet::new();
    for id in ids {
        if !id.is_empty() && seen.insert(id.clone()) {
            out.push(id.clone());
        }
    }
    out
}

/// Resolves user display identities and own-device labels in batched SQLite queries.
///
/// # Errors
/// Returns [`RepoError::Storage`] or [`RepoError::CorruptRow`].
#[inline(never)]
pub fn resolve_display_identities<S: StoragePort + ?Sized>(
    storage: &mut S,
    query: &DisplayIdentityQuery<'_>,
) -> Result<ResolvedDisplayIdentities, RepoError> {
    let unique_users = dedup_non_empty(query.user_ids);
    let dir_entries = match query.organization_id.filter(|s| !s.is_empty()) {
        Some(org_id) if !unique_users.is_empty() => {
            let refs: Vec<&str> = unique_users.iter().map(String::as_str).collect();
            let json = encode_json_string_array(&refs);
            query_org_directory_display_entries(storage, org_id, Some(&json))?
        }
        _ => Vec::new(),
    };
    let requester = query.requester_user_id.filter(|s| !s.is_empty());
    let users = unique_users
        .into_iter()
        .map(|user_id| {
            let is_self = requester == Some(user_id.as_str());
            let found = dir_entries
                .binary_search_by(|e| e.user_id.as_str().cmp(user_id.as_str()))
                .ok()
                .and_then(|idx| dir_entries.get(idx));
            let (roster_status, profile_document_id, display_name) = match found {
                Some(entry) => (
                    Some(entry.status.clone()),
                    entry.profile_document_id.clone(),
                    entry.display_name.clone(),
                ),
                None => (None, None, None),
            };
            let fallback_label = if is_self {
                "You".to_owned()
            } else if let Some(ref name) = display_name {
                name.clone()
            } else {
                short_display_id(&user_id)
            };
            ResolvedUserDisplayIdentity {
                user_id,
                display_name,
                fallback_label,
                is_self,
                roster_status,
                profile_document_id,
            }
        })
        .collect();

    let unique_devices = dedup_non_empty(query.device_ids);
    let (own_labels, current_device_id) = match (
        query.identity_trust_domain.filter(|s| !s.is_empty()),
        requester,
    ) {
        (Some(domain), Some(uid)) if !unique_devices.is_empty() => (
            list_own_device_labels(storage, domain, uid)?,
            get_user_device_enrollment(storage, domain, uid)?.map(|e| e.device_id),
        ),
        _ => (StringMap::new(), None),
    };
    let devices = unique_devices
        .into_iter()
        .map(|device_id| {
            let (lookup_uuid, is_root) = canonical_device_lookup_key(&device_id);
            let is_current_device =
                lookup_uuid.is_some() && current_device_id.as_deref() == lookup_uuid;
            let device_label = lookup_uuid
                .and_then(|uuid| own_labels.get(uuid))
                .and_then(format_own_device_label);
            let fallback_label = if let Some(ref label) = device_label {
                label.clone()
            } else if is_root {
                "Root key".to_owned()
            } else {
                let short = short_display_id(lookup_uuid.unwrap_or(&device_id));
                format!("Device {short}")
            };
            ResolvedDeviceDisplayIdentity {
                device_id,
                device_label,
                fallback_label,
                is_current_device,
            }
        })
        .collect();

    Ok(ResolvedDisplayIdentities { users, devices })
}
