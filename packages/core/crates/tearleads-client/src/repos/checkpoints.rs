//! Monotonic anti-rollback checkpoints (`access_manifest_checkpoints`,
//! `document_purge_checkpoints`, and `principal_policy_checkpoints`).

use crate::ports::{SqlRow, SqlValue, StoragePort};

pub use super::checkpoint_decisions::{
    AccessManifestCheckpointDecision, DocumentPurgeCheckpointDecision, DocumentPurgeCheckpointRef,
    PrincipalPolicyCheckpointDecision, PrincipalPolicyPinRef, PrincipalPolicyStateRef,
    decide_access_manifest_checkpoint_transition, decide_document_purge_checkpoint_transition,
    decide_principal_policy_checkpoint_transition,
};
pub use super::principal_policy_checkpoints::{
    PrincipalPolicyCheckpoint, PrincipalPolicyPin, advance_principal_policy_checkpoint,
    advance_principal_policy_checkpoint_along, get_principal_policy_checkpoint,
    list_principal_policy_checkpoints, pin_principal_policy_owner,
};
use super::restored_checkpoints::{VerifiedState, compare_with_restored_checkpoints};
use super::{RepoError, exec_sql, req_i64, req_text, run_in_savepoint};

/// Monotonic anti-rollback pin in `access_manifest_checkpoints`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AccessManifestCheckpoint {
    /// Access object kind (`container`, `document`, etc.).
    pub object_kind: String,
    /// Owning organization id.
    pub organization_id: String,
    /// Stable object id.
    pub object_id: String,
    /// Highest verified manifest epoch.
    pub epoch: i64,
    /// Hex SHA-256 manifest hash pinned at `epoch`.
    pub manifest_hash: String,
    /// Local ISO-8601 timestamp when pinned.
    pub updated_at: String,
}

/// Reads one `access_manifest_checkpoints` row by primary key.
///
/// # Errors
/// Returns [`RepoError::Storage`] or [`RepoError::CorruptRow`].
pub fn get_access_manifest_checkpoint<S: StoragePort + ?Sized>(
    storage: &mut S,
    object_kind: &str,
    organization_id: &str,
    object_id: &str,
) -> Result<Option<AccessManifestCheckpoint>, RepoError> {
    let res = exec_sql(
        storage,
        r#"SELECT object_kind, organization_id, object_id, epoch, manifest_hash, updated_at
           FROM "access_manifest_checkpoints"
           WHERE object_kind = ?1 AND organization_id = ?2 AND object_id = ?3"#,
        vec![
            SqlValue::Text(object_kind.to_owned()),
            SqlValue::Text(organization_id.to_owned()),
            SqlValue::Text(object_id.to_owned()),
        ],
    )?;
    res.rows
        .first()
        .map(decode_access_manifest_checkpoint)
        .transpose()
}

fn decode_access_manifest_checkpoint(row: &SqlRow) -> Result<AccessManifestCheckpoint, RepoError> {
    Ok(AccessManifestCheckpoint {
        object_kind: req_text(row, "access_manifest_checkpoints", "object_kind")?,
        organization_id: req_text(row, "access_manifest_checkpoints", "organization_id")?,
        object_id: req_text(row, "access_manifest_checkpoints", "object_id")?,
        epoch: req_i64(row, "access_manifest_checkpoints", "epoch")?,
        manifest_hash: req_text(row, "access_manifest_checkpoints", "manifest_hash")?,
        updated_at: req_text(row, "access_manifest_checkpoints", "updated_at")?,
    })
}

/// Lists the checkpoints of one object under every organization, the first one
/// written first. An object never changes its organization, so more than one
/// means that this device once accepted a false one.
///
/// The primary key names the organization before the object. This steps through
/// the few organizations there are instead of reading every object's row.
///
/// # Errors
/// Returns [`RepoError::Storage`] or [`RepoError::CorruptRow`].
pub fn list_access_manifest_checkpoints_of_object<S: StoragePort + ?Sized>(
    storage: &mut S,
    object_kind: &str,
    object_id: &str,
) -> Result<Vec<AccessManifestCheckpoint>, RepoError> {
    let res = exec_sql(
        storage,
        r#"WITH RECURSIVE orgs(id) AS (
             SELECT min(organization_id) FROM "access_manifest_checkpoints"
             WHERE object_kind = ?1
             UNION ALL
             SELECT (SELECT min(next.organization_id) FROM "access_manifest_checkpoints" next
                     WHERE next.object_kind = ?1 AND next.organization_id > orgs.id)
             FROM orgs WHERE orgs.id IS NOT NULL
           )
           SELECT c.object_kind, c.organization_id, c.object_id, c.epoch, c.manifest_hash,
                  c.updated_at
           FROM orgs CROSS JOIN "access_manifest_checkpoints" c
             ON c.object_kind = ?1 AND c.organization_id = orgs.id AND c.object_id = ?2
           ORDER BY c.rowid"#,
        vec![
            SqlValue::Text(object_kind.to_owned()),
            SqlValue::Text(object_id.to_owned()),
        ],
    )?;
    res.rows
        .iter()
        .map(decode_access_manifest_checkpoint)
        .collect()
}

/// Removes a checkpoint that turned out to be false.
///
/// # Errors
/// Returns [`RepoError::Storage`].
pub fn delete_access_manifest_checkpoint<S: StoragePort + ?Sized>(
    storage: &mut S,
    object_kind: &str,
    organization_id: &str,
    object_id: &str,
) -> Result<(), RepoError> {
    let _ = exec_sql(
        storage,
        r#"DELETE FROM "access_manifest_checkpoints"
           WHERE object_kind = ?1 AND organization_id = ?2 AND object_id = ?3"#,
        vec![
            SqlValue::Text(object_kind.to_owned()),
            SqlValue::Text(organization_id.to_owned()),
            SqlValue::Text(object_id.to_owned()),
        ],
    )?;
    Ok(())
}

/// [`advance_access_manifest_checkpoint_along`] for a state without its history.
///
/// # Errors
/// As there.
pub fn advance_access_manifest_checkpoint<S: StoragePort + ?Sized>(
    storage: &mut S,
    candidate: &AccessManifestCheckpoint,
) -> Result<AccessManifestCheckpoint, RepoError> {
    advance_access_manifest_checkpoint_along(storage, candidate, false, |_| None)
}

/// Monotonically advances an `access_manifest_checkpoints` pin inside a
/// savepoint. Refuses rollbacks (`epoch < stored`) and same-epoch equivocation.
///
/// Compares `candidate` also with what a restored file says, which refuses nothing.
/// `is_newest` is as in [`VerifiedState`]. `shown_at` gives the manifest hash at an
/// earlier epoch, if its history shows it.
///
/// # Errors
/// Returns [`RepoError::RollbackDetected`], [`RepoError::EquivocationDetected`],
/// [`RepoError::InvalidInput`], or [`RepoError::Storage`].
pub fn advance_access_manifest_checkpoint_along<S: StoragePort + ?Sized>(
    storage: &mut S,
    candidate: &AccessManifestCheckpoint,
    is_newest: bool,
    shown_at: impl Fn(i64) -> Option<String>,
) -> Result<AccessManifestCheckpoint, RepoError> {
    let verified = VerifiedState {
        object_kind: &candidate.object_kind,
        object_id: &candidate.object_id,
        organization_id: &candidate.organization_id,
        position: candidate.epoch,
        hash: &candidate.manifest_hash,
        is_newest,
        now_iso: &candidate.updated_at,
    };
    if candidate.epoch < 1 {
        return Err(RepoError::invalid_input(
            "access manifest checkpoint epoch must be >= 1",
        ));
    }
    let scope = format!(
        "access_manifest:{}/{}/{}",
        candidate.object_kind, candidate.organization_id, candidate.object_id
    );
    run_in_savepoint(storage, "advance_access_cp", |tx| {
        let existing = get_access_manifest_checkpoint(
            tx,
            &candidate.object_kind,
            &candidate.organization_id,
            &candidate.object_id,
        )?;
        match decide_access_manifest_checkpoint_transition(
            existing
                .as_ref()
                .map(|row| (row.epoch, row.manifest_hash.as_str())),
            candidate.epoch,
            &candidate.manifest_hash,
        ) {
            AccessManifestCheckpointDecision::InvalidEpoch => {
                return Err(RepoError::invalid_input(
                    "access manifest checkpoint epoch must be >= 1",
                ));
            }
            AccessManifestCheckpointDecision::Rollback {
                stored_epoch,
                candidate_epoch,
            } => {
                return Err(RepoError::RollbackDetected {
                    scope,
                    stored_version: stored_epoch,
                    candidate_version: candidate_epoch,
                });
            }
            AccessManifestCheckpointDecision::Equivocation { epoch } => {
                let stored_hash = existing
                    .as_ref()
                    .map_or("", |row| row.manifest_hash.as_str());
                return Err(RepoError::EquivocationDetected {
                    scope,
                    detail: format!(
                        "epoch {epoch} pinned hash {stored_hash}, got {}",
                        candidate.manifest_hash
                    ),
                });
            }
            AccessManifestCheckpointDecision::KeepExisting => {
                let Some(row) = existing else {
                    return Err(RepoError::InvalidInput(
                        "unexpected KeepExisting decision without stored access checkpoint"
                            .to_owned(),
                    ));
                };
                compare_with_restored_checkpoints(tx, &verified, &shown_at)?;
                return Ok(row);
            }
            AccessManifestCheckpointDecision::Advance => {}
        }
        compare_with_restored_checkpoints(tx, &verified, &shown_at)?;
        let _ = exec_sql(
            tx,
            r#"INSERT INTO "access_manifest_checkpoints"
                 (object_kind, organization_id, object_id, epoch, manifest_hash, updated_at)
               VALUES (?1, ?2, ?3, ?4, ?5, ?6)
               ON CONFLICT (object_kind, organization_id, object_id) DO UPDATE SET
                 epoch = excluded.epoch,
                 manifest_hash = excluded.manifest_hash,
                 updated_at = excluded.updated_at"#,
            vec![
                SqlValue::Text(candidate.object_kind.clone()),
                SqlValue::Text(candidate.organization_id.clone()),
                SqlValue::Text(candidate.object_id.clone()),
                SqlValue::Integer(candidate.epoch),
                SqlValue::Text(candidate.manifest_hash.clone()),
                SqlValue::Text(candidate.updated_at.clone()),
            ],
        )?;
        Ok(candidate.clone())
    })
}

/// Terminal immutable pin in `document_purge_checkpoints`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DocumentPurgeCheckpoint {
    /// Purged server document id.
    pub document_id: String,
    /// Organization owning the purged document.
    pub organization_id: String,
    /// Hex SHA-256 hash of the bound document manifest head.
    pub document_manifest_hash: String,
    /// Hex SHA-256 hash of the verified purge event.
    pub purge_event_hash: String,
    /// First-recorded ISO-8601 timestamp (immutable on idempotent repeats).
    pub updated_at: String,
}

/// Reads one `document_purge_checkpoints` row by `document_id`.
///
/// # Errors
/// Returns [`RepoError::Storage`] or [`RepoError::CorruptRow`].
pub fn get_document_purge_checkpoint<S: StoragePort + ?Sized>(
    storage: &mut S,
    document_id: &str,
) -> Result<Option<DocumentPurgeCheckpoint>, RepoError> {
    let res = exec_sql(
        storage,
        r#"SELECT document_id, organization_id, document_manifest_hash, purge_event_hash, updated_at
           FROM "document_purge_checkpoints" WHERE document_id = ?1"#,
        vec![SqlValue::Text(document_id.to_owned())],
    )?;
    let Some(row) = res.rows.first() else {
        return Ok(None);
    };
    Ok(Some(DocumentPurgeCheckpoint {
        document_id: req_text(row, "document_purge_checkpoints", "document_id")?,
        organization_id: req_text(row, "document_purge_checkpoints", "organization_id")?,
        document_manifest_hash: req_text(
            row,
            "document_purge_checkpoints",
            "document_manifest_hash",
        )?,
        purge_event_hash: req_text(row, "document_purge_checkpoints", "purge_event_hash")?,
        updated_at: req_text(row, "document_purge_checkpoints", "updated_at")?,
    }))
}

/// Records a terminal `document_purge_checkpoints` pin. Identical repeats are
/// idempotent (preserving `updated_at`); any conflicting organization or hash is
/// refused as [`RepoError::EquivocationDetected`].
///
/// # Errors
/// Returns [`RepoError::EquivocationDetected`] or [`RepoError::Storage`].
pub fn record_document_purge_checkpoint<S: StoragePort + ?Sized>(
    storage: &mut S,
    pin: &DocumentPurgeCheckpoint,
) -> Result<DocumentPurgeCheckpoint, RepoError> {
    run_in_savepoint(storage, "record_purge_cp", |tx| {
        let existing = get_document_purge_checkpoint(tx, &pin.document_id)?;
        let decision = decide_document_purge_checkpoint_transition(
            existing.as_ref().map(|row| DocumentPurgeCheckpointRef {
                organization_id: &row.organization_id,
                document_manifest_hash: &row.document_manifest_hash,
                purge_event_hash: &row.purge_event_hash,
            }),
            DocumentPurgeCheckpointRef {
                organization_id: &pin.organization_id,
                document_manifest_hash: &pin.document_manifest_hash,
                purge_event_hash: &pin.purge_event_hash,
            },
        );
        match decision {
            DocumentPurgeCheckpointDecision::Equivocation => {
                return Err(RepoError::EquivocationDetected {
                    scope: format!("document_purge:{}", pin.document_id),
                    detail: "terminal purge checkpoint conflicts with stored pin".to_owned(),
                });
            }
            DocumentPurgeCheckpointDecision::KeepExisting => {
                let Some(row) = existing else {
                    return Err(RepoError::InvalidInput(
                        "unexpected KeepExisting decision without stored purge checkpoint"
                            .to_owned(),
                    ));
                };
                return Ok(row);
            }
            DocumentPurgeCheckpointDecision::Record => {}
        }
        let _ = exec_sql(
            tx,
            r#"INSERT INTO "document_purge_checkpoints"
                 (document_id, organization_id, document_manifest_hash, purge_event_hash, updated_at)
               VALUES (?1, ?2, ?3, ?4, ?5)"#,
            vec![
                SqlValue::Text(pin.document_id.clone()),
                SqlValue::Text(pin.organization_id.clone()),
                SqlValue::Text(pin.document_manifest_hash.clone()),
                SqlValue::Text(pin.purge_event_hash.clone()),
                SqlValue::Text(pin.updated_at.clone()),
            ],
        )?;
        Ok(pin.clone())
    })
}
