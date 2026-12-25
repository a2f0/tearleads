//! How far a restored file says that the server had got.
//!
//! Anybody can have written a backup, so its checkpoints prove nothing about the server.
//! They are kept beside those of this device, and compared with the next state of the
//! object that this device verifies. If they contradict each other, that is recorded
//! once, and the device follows the server, as it would without the file.

use tearleads_core::canonical::StringMap;
use tearleads_core::keying::KeyingVerificationCode;

use crate::ports::{SqlValue, StoragePort};

use super::incidents::{SecurityIncidentWrite, append_security_incident};
use super::{RepoError, exec_sql, req_i64, req_text};

const TABLE: &str = "restored_checkpoints";

/// The operation of an incident about a state that contradicts a restored file.
pub const RESTORED_CHECKPOINT_CONTRADICTED: &str = "backup.checkpoint";

/// One checkpoint of a restored file.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RestoredCheckpoint {
    /// `container`, `document` or `blob`, or `group` or `organization` for a policy.
    pub object_kind: String,
    /// The object, or the group or organization of the policy.
    pub object_id: String,
    /// The organization that it belongs to.
    pub organization_id: String,
    /// The epoch, or the version of a policy.
    pub position: i64,
    /// The hash of the state at `position`.
    pub hash: String,
}

/// A state that this device has just verified.
#[derive(Debug, Clone, Copy)]
pub struct VerifiedState<'a> {
    /// As in [`RestoredCheckpoint::object_kind`].
    pub object_kind: &'a str,
    /// The object.
    pub object_id: &'a str,
    /// The organization that it belongs to.
    pub organization_id: &'a str,
    /// The epoch, or the version of a policy.
    pub position: i64,
    /// The hash of the state at `position`.
    pub hash: &'a str,
    /// Whether the server has given this as its newest state since the restore. Only then can
    /// it be behind a file. A state that was asked for by its hash, that a proof shows as it
    /// was, or that this device held already says nothing about how far the server is.
    pub is_newest: bool,
    /// Now, as ISO-8601 text.
    pub now_iso: &'a str,
}

/// How a verified state stands to a checkpoint of a file.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Standing {
    /// The server has shown the state that the file names.
    Confirmed,
    /// The server has not shown what was at that place, and may well have it.
    Open,
    /// Not both can be true.
    Contradicted(KeyingVerificationCode),
}

/// `shown` is the hash at the place of `restored`, if the server has shown it.
///
/// Every object kind (`container`, `document`, `blob`, `group`, `organization`) belongs to
/// a single organization and never changes it (`checkpoints::list_access_manifest_checkpoints_of_object`,
/// `false_deletions`), so a restored row naming another organization is always `ObjectMismatch`.
fn standing_of(
    restored: &RestoredCheckpoint,
    verified: &VerifiedState<'_>,
    shown: Option<&str>,
) -> Standing {
    if restored.organization_id != verified.organization_id {
        return Standing::Contradicted(KeyingVerificationCode::ObjectMismatch);
    }
    if verified.position < restored.position {
        return if verified.is_newest {
            Standing::Contradicted(KeyingVerificationCode::Rollback)
        } else {
            Standing::Open
        };
    }
    let shown = if verified.position == restored.position {
        Some(verified.hash)
    } else {
        shown
    };
    match shown {
        Some(hash) if hash == restored.hash => Standing::Confirmed,
        Some(_) => Standing::Contradicted(KeyingVerificationCode::Equivocation),
        None => Standing::Open,
    }
}

/// Keeps the checkpoints of a file that is being restored, instead of those of an
/// earlier one.
///
/// # Errors
/// Returns [`RepoError::Storage`].
pub fn replace_restored_checkpoints<S: StoragePort + ?Sized>(
    storage: &mut S,
    checkpoints: &[RestoredCheckpoint],
) -> Result<(), RepoError> {
    let _ = exec_sql(storage, r#"DELETE FROM "restored_checkpoints""#, Vec::new())?;
    for it in checkpoints {
        let _ = exec_sql(
            storage,
            r#"INSERT INTO "restored_checkpoints"
                 (object_kind, object_id, organization_id, position, hash)
               VALUES (?1, ?2, ?3, ?4, ?5)"#,
            vec![
                SqlValue::Text(it.object_kind.clone()),
                SqlValue::Text(it.object_id.clone()),
                SqlValue::Text(it.organization_id.clone()),
                SqlValue::Integer(it.position),
                SqlValue::Text(it.hash.clone()),
            ],
        )?;
    }
    Ok(())
}

/// Lists what a restored file says about an object, and no state has settled yet.
///
/// # Errors
/// Returns [`RepoError::Storage`] or [`RepoError::CorruptRow`].
pub fn list_restored_checkpoints<S: StoragePort + ?Sized>(
    storage: &mut S,
    object_kind: &str,
    object_id: &str,
) -> Result<Vec<RestoredCheckpoint>, RepoError> {
    let res = exec_sql(
        storage,
        r#"SELECT object_kind, object_id, organization_id, position, hash
           FROM "restored_checkpoints" WHERE object_kind = ?1 AND object_id = ?2"#,
        vec![
            SqlValue::Text(object_kind.to_owned()),
            SqlValue::Text(object_id.to_owned()),
        ],
    )?;
    let read = |row| {
        Ok(RestoredCheckpoint {
            object_kind: req_text(row, TABLE, "object_kind")?,
            object_id: req_text(row, TABLE, "object_id")?,
            organization_id: req_text(row, TABLE, "organization_id")?,
            position: req_i64(row, TABLE, "position")?,
            hash: req_text(row, TABLE, "hash")?,
        })
    };
    res.rows.iter().map(read).collect()
}

/// The hash that the history of a verified state shows for an earlier epoch or version, if it
/// shows one. Not a type parameter: each caller would add a copy of the functions that take
/// it to the engine.
pub type ShownAt<'a> = &'a dyn Fn(i64) -> Option<String>;

/// Compares `verified`, which this device accepts, with what a restored file says about
/// the object. `shown_at` gives the hash of an earlier state in its history.
///
/// This never refuses `verified`: the checkpoints of this device alone decide that. A
/// contradiction leaves one incident that names the restored file.
///
/// # Errors
/// Returns [`RepoError`] if storage fails.
pub fn compare_with_restored_checkpoints<S: StoragePort + ?Sized>(
    storage: &mut S,
    verified: &VerifiedState<'_>,
    shown_at: ShownAt<'_>,
) -> Result<(), RepoError> {
    for restored in list_restored_checkpoints(storage, verified.object_kind, verified.object_id)? {
        let shown = (restored.organization_id == verified.organization_id
            && verified.position > restored.position)
            .then(|| shown_at(restored.position))
            .flatten();
        match standing_of(&restored, verified, shown.as_deref()) {
            Standing::Open => continue,
            Standing::Confirmed => {}
            Standing::Contradicted(code) => {
                let hash_served = shown.unwrap_or_else(|| verified.hash.to_owned());
                let _ = append_security_incident(
                    storage,
                    &incident_of(&restored, verified, code, hash_served),
                )?;
            }
        }
        let _ = exec_sql(
            storage,
            r#"DELETE FROM "restored_checkpoints"
               WHERE object_kind = ?1 AND object_id = ?2 AND organization_id = ?3"#,
            vec![
                SqlValue::Text(restored.object_kind),
                SqlValue::Text(restored.object_id),
                SqlValue::Text(restored.organization_id),
            ],
        )?;
    }
    Ok(())
}

fn incident_of(
    restored: &RestoredCheckpoint,
    verified: &VerifiedState<'_>,
    code: KeyingVerificationCode,
    hash_served: String,
) -> SecurityIncidentWrite {
    // Incidents have one kind for groups and organizations.
    let object_kind = match verified.object_kind {
        "group" | "organization" => "principal",
        other => other,
    };
    SecurityIncidentWrite {
        trust_domain: None,
        code: code.as_str().to_owned(),
        operation: RESTORED_CHECKPOINT_CONTRADICTED.to_owned(),
        object_kind: object_kind.to_owned(),
        object_id: Some(verified.object_id.to_owned()),
        organization_id: Some(verified.organization_id.to_owned()),
        evidence_hashes: StringMap::from([
            ("restoredFileHash".to_owned(), restored.hash.clone()),
            ("servedHash".to_owned(), hash_served),
        ]),
        detected_at: verified.now_iso.to_owned(),
        last_detected_at: verified.now_iso.to_owned(),
        occurrence_count: 1,
    }
}
