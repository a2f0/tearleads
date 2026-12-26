//! Repositories for `containers`, `container_hydration_tombstones`,
//! `verified_session_roots`, and `superseded_container_bindings`.

use crate::ports::{SqlRow, SqlValue, StoragePort};
use tearleads_core::canonical::StringSet;

use super::checkpoints::list_access_manifest_checkpoints_of_object;
use super::container_organization::get_listed_container_organization;
pub use super::containers_removal::{
    DiscoveryQuarantineOutcome, count_pending_container_intents, delete_containers_cascade,
    get_unsynced_container_move_source, has_unsynced_container_structural_intent,
    list_unsynced_container_move_sources, quarantine_containers_discovery,
    quarantine_containers_discovery_preserving, update_unsynced_container_move_source,
};
use super::{RepoError, exec_sql, opt_text_bind, req_bool, req_i64, req_text, run_in_savepoint};

/// Materialized local container row from `containers`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ContainerRecord {
    /// Stable container id.
    pub id: String,
    /// Owning organization id.
    pub organization_id: String,
    /// Parent container id (`None` for top-level roots).
    pub parent_id: Option<String>,
    /// Server id of the container's encrypted metadata document.
    pub metadata_document_id: Option<String>,
    /// System slot (`sys_v1_...`) or `None` for ordinary folders.
    pub system_slot: Option<String>,
    /// Decrypted display name (`None` falls back to `/` or `Untitled` at read time).
    pub display_name: Option<String>,
    /// Decrypted custom icon slug.
    pub icon: Option<String>,
    /// Effective access level (`read`, `write`, `admin`).
    pub effective_access_level: String,
    /// Whether listed by the root sync lane.
    pub root_lane_member: bool,
    /// First-inserted local ISO-8601 timestamp (preserved across upserts).
    pub local_created_at: String,
    /// Latest local ISO-8601 modification timestamp.
    pub local_updated_at: String,
    /// Server creation ISO-8601 timestamp once synced.
    pub server_created_at: Option<String>,
    /// Server update ISO-8601 timestamp once synced.
    pub server_updated_at: Option<String>,
}

fn decode_container(row: &SqlRow) -> Result<ContainerRecord, RepoError> {
    let mut r = super::RowReader::new(row, "containers");
    let rec = ContainerRecord {
        id: r.req_text("id"),
        organization_id: r.req_text("organization_id"),
        parent_id: r.opt_text("parent_id"),
        metadata_document_id: r.opt_text("metadata_document_id"),
        system_slot: r.opt_text("system_slot"),
        display_name: r.opt_text("display_name"),
        icon: r.opt_text("icon"),
        effective_access_level: r.req_text("effective_access_level"),
        root_lane_member: r.req_bool("root_lane_member"),
        local_created_at: r.req_text("local_created_at"),
        local_updated_at: r.req_text("local_updated_at"),
        server_created_at: r.opt_text("server_created_at"),
        server_updated_at: r.opt_text("server_updated_at"),
    };
    r.finish(rec)
}

const SELECT_CONTAINER_COLS: &str = "id, organization_id, parent_id, metadata_document_id, \
    system_slot, display_name, icon, effective_access_level, root_lane_member, \
    local_created_at, local_updated_at, server_created_at, server_updated_at";

/// Inserts or updates a `containers` row, preserving the original
/// `local_created_at` on conflict and rejecting cross-organization reassignment
/// with [`RepoError::OwnershipMismatch`]. A folder whose row is gone keeps the
/// organization of that row and of its first checkpoint, so removing it and
/// listing it again does not move it either.
///
/// # Errors
/// Returns [`RepoError::OwnershipMismatch`], [`RepoError::Storage`],
/// [`RepoError::Schema`], or [`RepoError::CorruptRow`].
pub fn upsert_container<S: StoragePort + ?Sized>(
    storage: &mut S,
    record: &ContainerRecord,
) -> Result<(), RepoError> {
    run_in_savepoint(storage, "upsert_container", |tx| {
        let existing = exec_sql(
            tx,
            r#"SELECT organization_id FROM "containers" WHERE id = ?1"#,
            vec![SqlValue::Text(record.id.clone())],
        )?;
        let stored_org = match existing.rows.first() {
            Some(row) => req_text(row, "containers", "organization_id")?,
            None => String::new(),
        };
        let known_orgs = if stored_org.is_empty() && !record.organization_id.is_empty() {
            let listed = get_listed_container_organization(tx, &record.id)?;
            let pinned = list_access_manifest_checkpoints_of_object(tx, "container", &record.id)?;
            let first = pinned.into_iter().next().map(|first| first.organization_id);
            listed
                .map(|listed| listed.organization_id)
                .into_iter()
                .chain(first)
                .collect()
        } else {
            vec![stored_org]
        };
        for known_org in known_orgs {
            if !known_org.is_empty() && known_org != record.organization_id {
                return Err(RepoError::OwnershipMismatch {
                    scope: format!("container:{}", record.id),
                    expected_org: known_org,
                    actual_org: record.organization_id.clone(),
                });
            }
        }
        let _ = exec_sql(
            tx,
            r#"INSERT INTO "containers" (
                 id, organization_id, parent_id, metadata_document_id, system_slot,
                 display_name, icon, effective_access_level, root_lane_member,
                 local_created_at, local_updated_at, server_created_at, server_updated_at
               ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13)
               ON CONFLICT (id) DO UPDATE SET
                 organization_id = CASE
                   WHEN containers.organization_id = '' THEN excluded.organization_id
                   ELSE containers.organization_id
                 END,
                 parent_id = excluded.parent_id,
                 metadata_document_id = excluded.metadata_document_id,
                 system_slot = excluded.system_slot,
                 display_name = excluded.display_name,
                 icon = excluded.icon,
                 effective_access_level = excluded.effective_access_level,
                 root_lane_member = excluded.root_lane_member,
                 local_updated_at = excluded.local_updated_at,
                 server_created_at = excluded.server_created_at,
                 server_updated_at = excluded.server_updated_at"#,
            vec![
                SqlValue::Text(record.id.clone()),
                SqlValue::Text(record.organization_id.clone()),
                opt_text_bind(record.parent_id.as_deref()),
                opt_text_bind(record.metadata_document_id.as_deref()),
                opt_text_bind(record.system_slot.as_deref()),
                opt_text_bind(record.display_name.as_deref()),
                opt_text_bind(record.icon.as_deref()),
                SqlValue::Text(record.effective_access_level.clone()),
                SqlValue::Integer(i64::from(record.root_lane_member)),
                SqlValue::Text(record.local_created_at.clone()),
                SqlValue::Text(record.local_updated_at.clone()),
                opt_text_bind(record.server_created_at.as_deref()),
                opt_text_bind(record.server_updated_at.as_deref()),
            ],
        )?;
        Ok(())
    })
}

/// Fetches one `containers` row by primary key.
///
/// # Errors
/// Returns [`RepoError::Storage`] or [`RepoError::CorruptRow`].
pub fn get_container<S: StoragePort + ?Sized>(
    storage: &mut S,
    container_id: &str,
) -> Result<Option<ContainerRecord>, RepoError> {
    let res = exec_sql(
        storage,
        &format!(r#"SELECT {SELECT_CONTAINER_COLS} FROM "containers" WHERE id = ?1"#),
        vec![SqlValue::Text(container_id.to_owned())],
    )?;
    res.rows.first().map(decode_container).transpose()
}

/// Lists child containers under `parent_id` (using `containers_parent_idx`).
///
/// # Errors
/// Returns [`RepoError::Storage`] or [`RepoError::CorruptRow`].
pub fn list_child_containers<S: StoragePort + ?Sized>(
    storage: &mut S,
    parent_id: &str,
) -> Result<Vec<ContainerRecord>, RepoError> {
    let res = exec_sql(
        storage,
        &format!(
            r#"SELECT {SELECT_CONTAINER_COLS} FROM "containers"
               WHERE parent_id = ?1 ORDER BY local_created_at ASC, id ASC"#
        ),
        vec![SqlValue::Text(parent_id.to_owned())],
    )?;
    res.rows.iter().map(decode_container).collect()
}

/// Lists the synced containers that this device last saw anywhere below `ids`.
///
/// # Errors
/// Returns [`RepoError::Storage`] or [`RepoError::CorruptRow`].
pub fn list_synced_containers_below<S: StoragePort + ?Sized>(
    storage: &mut S,
    ids: &StringSet,
) -> Result<Vec<String>, RepoError> {
    let mut below = StringSet::new();
    for id in ids {
        let res = exec_sql(
            storage,
            r#"WITH RECURSIVE below(id, synced) AS (
                 SELECT id, server_created_at FROM "containers" WHERE parent_id = ?1
                 UNION
                 SELECT c.id, c.server_created_at
                 FROM "containers" c JOIN below b ON c.parent_id = b.id
               )
               SELECT id FROM below WHERE synced IS NOT NULL"#,
            vec![SqlValue::Text(id.clone())],
        )?;
        for row in &res.rows {
            let _ = below.insert(req_text(row, "containers", "id")?);
        }
    }
    Ok(below.into_iter().collect())
}

/// Lists all containers marked `root_lane_member = 1` for `organization_id`.
///
/// # Errors
/// Returns [`RepoError::Storage`] or [`RepoError::CorruptRow`].
pub fn list_root_lane_containers<S: StoragePort + ?Sized>(
    storage: &mut S,
    organization_id: &str,
) -> Result<Vec<ContainerRecord>, RepoError> {
    let res = exec_sql(
        storage,
        &format!(
            r#"SELECT {SELECT_CONTAINER_COLS} FROM "containers"
               WHERE organization_id = ?1 AND root_lane_member = 1
               ORDER BY id ASC"#
        ),
        vec![SqlValue::Text(organization_id.to_owned())],
    )?;
    res.rows.iter().map(decode_container).collect()
}

/// Lists every cached container row across all organizations ordered by `id ASC`.
///
/// # Errors
/// Returns [`RepoError::Storage`] or [`RepoError::CorruptRow`].
pub fn list_all_containers<S: StoragePort + ?Sized>(
    storage: &mut S,
) -> Result<Vec<ContainerRecord>, RepoError> {
    let res = exec_sql(
        storage,
        &format!(r#"SELECT {SELECT_CONTAINER_COLS} FROM "containers" ORDER BY id ASC"#),
        Vec::new(),
    )?;
    res.rows.iter().map(decode_container).collect()
}

/// Reason recorded on a `container_hydration_tombstones` row.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TombstoneReason {
    /// Server-confirmed container deletion (sticky over `AccessRevoked`).
    Deleted,
    /// Loss of access without confirmed deletion.
    AccessRevoked,
}

impl TombstoneReason {
    /// Canonical SQL tag.
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Deleted => "deleted",
            Self::AccessRevoked => "access_revoked",
        }
    }

    /// Parses canonical SQL tag.
    #[must_use]
    pub fn parse(value: &str) -> Option<Self> {
        match value {
            "deleted" => Some(Self::Deleted),
            "access_revoked" => Some(Self::AccessRevoked),
            _ => None,
        }
    }
}

/// Hydration fence row from `container_hydration_tombstones`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ContainerHydrationTombstone {
    /// Container id fenced by this tombstone.
    pub container_id: String,
    /// Monotonically rising removal generation (`>= 1`).
    pub generation: i64,
    /// Whether a verified restoration has cleared this removal generation.
    pub cleared: bool,
    /// Removal reason (`deleted` stays sticky over `access_revoked`).
    pub reason: TombstoneReason,
    /// Latest ISO-8601 timestamp (`max` of stored and new).
    pub updated_at: String,
}

/// Records a container removal in `container_hydration_tombstones`, raising
/// `generation`, clearing `cleared` back to `false`, keeping `deleted` sticky,
/// and preserving the later `updated_at`. A listing from before the removal no
/// longer asks for the container.
///
/// # Errors
/// Returns [`RepoError::Storage`] or [`RepoError::CorruptRow`].
pub fn record_container_tombstone<S: StoragePort + ?Sized>(
    storage: &mut S,
    container_id: &str,
    reason: TombstoneReason,
    updated_at: &str,
) -> Result<ContainerHydrationTombstone, RepoError> {
    run_in_savepoint(storage, "record_container_tombstone", |tx| {
        let _ = exec_sql(
            tx,
            r#"INSERT INTO "container_hydration_tombstones"
                 (container_id, generation, cleared, reason, updated_at)
               VALUES (?1, 1, 0, ?2, ?3)
               ON CONFLICT (container_id) DO UPDATE SET
                 generation = container_hydration_tombstones.generation + 1,
                 cleared = 0,
                 reason = CASE
                   WHEN container_hydration_tombstones.reason = 'deleted' THEN 'deleted'
                   ELSE excluded.reason
                 END,
                 updated_at = max(container_hydration_tombstones.updated_at, excluded.updated_at)"#,
            vec![
                SqlValue::Text(container_id.to_owned()),
                SqlValue::Text(reason.as_str().to_owned()),
                SqlValue::Text(updated_at.to_owned()),
            ],
        )?;
        let _ = exec_sql(
            tx,
            r#"DELETE FROM "container_restorations" WHERE container_id = ?1"#,
            vec![SqlValue::Text(container_id.to_owned())],
        )?;
        get_container_tombstone(tx, container_id)?.ok_or_else(|| RepoError::CorruptRow {
            table: "container_hydration_tombstones",
            column: "container_id",
            detail: "tombstone disappeared after upsert".to_owned(),
        })
    })
}

/// Reads one `container_hydration_tombstones` row.
///
/// # Errors
/// Returns [`RepoError::Storage`] or [`RepoError::CorruptRow`].
pub fn get_container_tombstone<S: StoragePort + ?Sized>(
    storage: &mut S,
    container_id: &str,
) -> Result<Option<ContainerHydrationTombstone>, RepoError> {
    let res = exec_sql(
        storage,
        r#"SELECT container_id, generation, cleared, reason, updated_at
           FROM "container_hydration_tombstones" WHERE container_id = ?1"#,
        vec![SqlValue::Text(container_id.to_owned())],
    )?;
    let Some(row) = res.rows.first() else {
        return Ok(None);
    };
    let raw_reason = req_text(row, "container_hydration_tombstones", "reason")?;
    let reason = TombstoneReason::parse(&raw_reason).ok_or_else(|| RepoError::CorruptRow {
        table: "container_hydration_tombstones",
        column: "reason",
        detail: format!("unknown reason {raw_reason}"),
    })?;
    Ok(Some(ContainerHydrationTombstone {
        container_id: req_text(row, "container_hydration_tombstones", "container_id")?,
        generation: req_i64(row, "container_hydration_tombstones", "generation")?,
        cleared: req_bool(row, "container_hydration_tombstones", "cleared")?,
        reason,
        updated_at: req_text(row, "container_hydration_tombstones", "updated_at")?,
    }))
}

/// Clears a tombstone only when its current `generation` matches
/// `expected_generation`, preventing a stale restoration from bypassing a newer
/// concurrent removal. Returns `true` when cleared.
///
/// # Errors
/// Returns [`RepoError::Storage`].
pub fn clear_container_tombstone_if_generation<S: StoragePort + ?Sized>(
    storage: &mut S,
    container_id: &str,
    expected_generation: i64,
) -> Result<bool, RepoError> {
    let res = exec_sql(
        storage,
        r#"UPDATE "container_hydration_tombstones"
           SET cleared = 1
           WHERE container_id = ?1 AND generation = ?2 AND cleared = 0"#,
        vec![
            SqlValue::Text(container_id.to_owned()),
            SqlValue::Integer(expected_generation),
        ],
    )?;
    Ok(res.rows_affected > 0)
}

pub use super::containers_session_roots::{
    PersonalRootProof, SupersededContainerBinding, VerifiedSessionRoot, get_personal_root_proof,
    get_verified_root_signer, insert_personal_root_proof_if_absent,
    is_container_binding_superseded, list_personal_root_proofs, list_superseded_container_bindings,
    list_verified_organization_roots, record_superseded_container_binding,
    upsert_personal_root_proof, upsert_verified_session_root,
};
