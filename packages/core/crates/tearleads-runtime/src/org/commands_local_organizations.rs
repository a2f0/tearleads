//! The organizations that this device knows, as the app lists them
//! (`ListLocalOrganizations`).

use serde_json::Value;
use tearleads_client::ports::{SqlQuery, SqlValue, StoragePort as _};
use tearleads_client::repos::RepoError;
use tearleads_client::repos::container_roles::list_container_role_claims;
use tearleads_client::repos::containers::{ContainerRecord, list_all_containers};
use tearleads_client::repos::refused_roots::without_refused_roots;
use tearleads_core::canonical::{StringMap, sort_stable_by};
use tearleads_engine::projectors::RawFieldValue;
use tearleads_proto::engine::v1::LocalOrganizationSummary;

use crate::documents::commands_documents::read_document_core;
use crate::host_bridge::{EngineHostCallbacks, HostStoragePort};
use crate::queries::commands_queries::{sql_raw_str, sql_str, sql_u64};
use crate::read_transaction::ReadTransaction;
use crate::sync::recovery::sync_root_refresh_runtime::{
    is_group_names_slot, is_reserved_org_root_slot,
};

/// What names an organization of which this device may hold no folder.
const KNOWN_SQL: &str = r#"SELECT organization_id, profile_document_id, updated_at
FROM "organization_read_model_state"
UNION ALL SELECT organization_id, NULL, NULL FROM "organization_founders"
UNION ALL SELECT organization_id, NULL, NULL FROM "organization_sync_pauses""#;

/// The documents that may have the name of an organization, the best one first. `?1` has
/// an array for each: its ID, the remote ID of its profile, and its folder of group names.
///
/// The title of a profile is its trimmed name, or a fixed text if it has none. Nothing but
/// the document itself tells that from a name that reads the same.
const NAMES_SQL: &str = r#"WITH known AS (
  SELECT key AS place, value ->> 0 AS org_id,
         'org-profile:' || (value ->> 0) AS made_here,
         value ->> 1 AS profile_id, value ->> 2 AS folder_id
  FROM json_each(?1))
SELECT k.place, p.local_id,
       CASE WHEN p.document_kind = 'organization_profile'
              AND p.title <> 'Organization Profile' THEN p.title END AS name
FROM known k
CROSS JOIN "document_projection" p
  ON (
       (p.local_id = k.made_here
        OR (p.document_kind = 'organization_profile'
            AND (p.local_id = k.profile_id OR p.document_id = k.profile_id)))
       AND COALESCE(
             NULLIF((SELECT c.organization_id FROM "containers" c WHERE c.id = p.container_id), ''),
             p.organization_id
           ) = k.org_id
     )
  OR p.container_id = k.folder_id
CROSS JOIN "documents" d
  ON d.app_kind = 'documents' AND d.local_id = p.local_id
 AND d.sync_failure_code IS NOT 'remotely_purged'
ORDER BY k.place,
  CASE WHEN p.local_id = k.made_here THEN 0 WHEN p.local_id = k.profile_id THEN 1
       WHEN p.document_id = k.profile_id THEN 2 ELSE 3 END,
  p.updated_at DESC, p.local_id"#;

#[derive(Default)]
struct KnownOrganization {
    profile_id: Option<String>,
    updated_at: Option<String>,
    folders: Vec<ContainerRecord>,
}

struct OrganizationEntry {
    summary: LocalOrganizationSummary,
    since: Option<String>,
    profile_id: Option<String>,
    names_folder_id: Option<String>,
}

impl KnownOrganization {
    /// `claims` has the unproven role of each folder that a listing gives one.
    fn into_entry(self, organization_id: String, claims: &StringMap<String>) -> OrganizationEntry {
        let holds_names = |slot: Option<&String>| {
            slot.is_some_and(|slot| is_group_names_slot(&organization_id, slot))
        };
        let is_reserved_root = |slot: Option<&String>| {
            slot.is_some_and(|slot| is_reserved_org_root_slot(&organization_id, slot))
        };
        // Reserved independent roots (Organization Metadata and Roster Profiles)
        // are roots as well; neither is the organization's data root even before
        // their role claim is proved.
        let root = self.folders.iter().find(|it| {
            it.parent_id.is_none()
                && it.system_slot.is_none()
                && !is_reserved_root(claims.get(&it.id))
        });
        // Anybody can claim the role for a folder of their own, so a claim gives no name.
        // Only a root container (`parent_id.is_none()`) may serve as the metadata folder.
        let names_folder = self.folders.iter().find(|it| {
            it.parent_id.is_none()
                && holds_names(it.system_slot.as_ref())
                && !claims.contains_key(&it.id)
        });
        let made = self.folders.iter().map(|it| &it.local_created_at);
        let since = root.map(|it| &it.local_created_at).or(made.min());
        OrganizationEntry {
            since: since.or(self.updated_at.as_ref()).cloned(),
            names_folder_id: names_folder.map(|it| it.id.clone()),
            summary: LocalOrganizationSummary {
                root_container_id: root.map(|it| it.id.clone()),
                name: None,
                organization_id,
            },
            profile_id: self.profile_id,
        }
    }
}

/// Lists the organizations by ID, without their names.
fn load_organizations<H: EngineHostCallbacks>(
    storage: &mut HostStoragePort<'_, H>,
) -> Result<Vec<OrganizationEntry>, RepoError> {
    let mut known: StringMap<KnownOrganization> = StringMap::new();
    let found = storage.exec(&SqlQuery {
        sql: KNOWN_SQL.to_owned(),
        bindings: Vec::new(),
    })?;
    for row in &found.rows {
        if let Some(id) = sql_str(row, "organization_id")
            && let Some(it) = known.get_or_insert_default(&id)
        {
            it.profile_id = it.profile_id.take().or(sql_str(row, "profile_document_id"));
            it.updated_at = it.updated_at.take().or(sql_str(row, "updated_at"));
        }
    }
    let folders = list_all_containers(storage)?;
    for folder in &folders {
        let _ = known.get_or_insert_default(&folder.organization_id);
    }
    for folder in without_refused_roots(storage, folders)? {
        if let Some(it) = known.get_mut(&folder.organization_id) {
            it.folders.push(folder);
        }
    }
    let claims = StringMap::from_pairs(list_container_role_claims(storage)?);
    let known = known.into_sorted_vec().into_iter();
    Ok(known.map(|(id, it)| it.into_entry(id, &claims)).collect())
}

/// The field `name` of a document, unless it has none or cannot be read.
fn read_name<H: EngineHostCallbacks>(host: &H, local_id: &str) -> Option<String> {
    let fields = read_document_core(host, local_id).ok()?.fields;
    let (_, value) = fields.into_iter().find(|(key, _)| key == "name")?;
    match value {
        RawFieldValue::String(name) => Some(name.trim().to_owned()).filter(|it| !it.is_empty()),
        _ => None,
    }
}

fn read_names<H: EngineHostCallbacks>(
    host: &H,
    entries: &mut [OrganizationEntry],
) -> Result<(), RepoError> {
    if entries.is_empty() {
        return Ok(());
    }
    let text = |id: Option<&String>| id.map_or(Value::Null, |id| Value::String(id.clone()));
    let asked = entries.iter().map(|it| {
        Value::Array(vec![
            text(Some(&it.summary.organization_id)),
            text(it.profile_id.as_ref()),
            text(it.names_folder_id.as_ref()),
        ])
    });
    let asked = Value::Array(asked.collect()).to_string();
    let found = HostStoragePort::new(host).exec(&SqlQuery {
        sql: NAMES_SQL.to_owned(),
        bindings: vec![SqlValue::Text(asked)],
    })?;
    for row in &found.rows {
        let place = usize::try_from(sql_u64(row, "place")).unwrap_or(usize::MAX);
        if let Some(it) = entries.get_mut(place)
            && it.summary.name.is_none()
        {
            it.summary.name =
                sql_str(row, "name").or_else(|| read_name(host, &sql_raw_str(row, "local_id")));
        }
    }
    Ok(())
}

/// Lists every organization that this device has a folder of or has heard of: first those
/// whose root folder it holds, by the age of that, and then the others by their age.
#[inline(never)]
pub(super) fn list_local_organizations<H: EngineHostCallbacks>(
    host: &H,
) -> Result<Vec<LocalOrganizationSummary>, RepoError> {
    let _read = ReadTransaction::begin(host);
    let mut entries = load_organizations(&mut HostStoragePort::new(host))?;
    // The sort is stable, so the ID decides between two of the same age.
    sort_stable_by(&mut entries, |a, b| {
        let has_no_root = |it: &OrganizationEntry| it.summary.root_container_id.is_none();
        (has_no_root(a), &a.since).cmp(&(has_no_root(b), &b.since))
    });
    read_names(host, &mut entries)?;
    Ok(entries.into_iter().map(|it| it.summary).collect())
}

#[cfg(test)]
#[path = "tests_local_organizations.rs"]
mod tests;
