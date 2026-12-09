//! Monotonic anti-rollback checkpoints (`access_manifest_checkpoints`,
//! `document_purge_checkpoints`, and `principal_policy_checkpoints`).

use crate::ports::{SqlValue, StoragePort};

use super::{RepoError, exec_sql, opt_i64, opt_text, req_i64, req_text, run_in_savepoint};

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
    let Some(row) = res.rows.first() else {
        return Ok(None);
    };
    Ok(Some(AccessManifestCheckpoint {
        object_kind: req_text(row, "access_manifest_checkpoints", "object_kind")?,
        organization_id: req_text(row, "access_manifest_checkpoints", "organization_id")?,
        object_id: req_text(row, "access_manifest_checkpoints", "object_id")?,
        epoch: req_i64(row, "access_manifest_checkpoints", "epoch")?,
        manifest_hash: req_text(row, "access_manifest_checkpoints", "manifest_hash")?,
        updated_at: req_text(row, "access_manifest_checkpoints", "updated_at")?,
    }))
}

/// Monotonically advances an `access_manifest_checkpoints` pin inside a
/// savepoint. Refuses rollbacks (`epoch < stored`) and same-epoch equivocation.
///
/// # Errors
/// Returns [`RepoError::RollbackDetected`], [`RepoError::EquivocationDetected`],
/// [`RepoError::InvalidInput`], or [`RepoError::Storage`].
pub fn advance_access_manifest_checkpoint<S: StoragePort + ?Sized>(
    storage: &mut S,
    candidate: &AccessManifestCheckpoint,
) -> Result<AccessManifestCheckpoint, RepoError> {
    if candidate.epoch < 1 {
        return Err(RepoError::InvalidInput(
            "access manifest checkpoint epoch must be >= 1".to_owned(),
        ));
    }
    let scope = format!(
        "access_manifest:{}/{}/{}",
        candidate.object_kind, candidate.organization_id, candidate.object_id
    );
    run_in_savepoint(storage, "advance_access_cp", |tx| {
        if let Some(existing) = get_access_manifest_checkpoint(
            tx,
            &candidate.object_kind,
            &candidate.organization_id,
            &candidate.object_id,
        )? {
            if candidate.epoch < existing.epoch {
                return Err(RepoError::RollbackDetected {
                    scope,
                    stored_version: existing.epoch,
                    candidate_version: candidate.epoch,
                });
            }
            if candidate.epoch == existing.epoch {
                if candidate.manifest_hash != existing.manifest_hash {
                    return Err(RepoError::EquivocationDetected {
                        scope,
                        detail: format!(
                            "epoch {} pinned hash {}, got {}",
                            existing.epoch, existing.manifest_hash, candidate.manifest_hash
                        ),
                    });
                }
                return Ok(existing);
            }
        }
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
        if let Some(existing) = get_document_purge_checkpoint(tx, &pin.document_id)? {
            if existing.organization_id != pin.organization_id
                || existing.document_manifest_hash != pin.document_manifest_hash
                || existing.purge_event_hash != pin.purge_event_hash
            {
                return Err(RepoError::EquivocationDetected {
                    scope: format!("document_purge:{}", pin.document_id),
                    detail: "terminal purge checkpoint conflicts with stored pin".to_owned(),
                });
            }
            return Ok(existing);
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

/// Pin state for a managed principal in `principal_policy_checkpoints`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum PrincipalPolicyPin {
    /// Owning organization is recorded before any policy version is pinned.
    OwnerOnly,
    /// Monotonic verified head version and state hash.
    Pinned {
        /// Highest verified policy head version (`>= 1`).
        version: i64,
        /// Hex SHA-256 state hash pinned at `version`.
        state_hash: String,
        /// ISO-8601 timestamp when last pinned.
        updated_at: String,
    },
}

/// Principal policy ownership and monotonic anti-rollback checkpoint in
/// `principal_policy_checkpoints`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PrincipalPolicyCheckpoint {
    /// Managed principal kind (`group` or `organization`).
    pub principal_type: String,
    /// Managed principal id.
    pub principal_id: String,
    /// Immutable owning organization id.
    pub organization_id: String,
    /// Closed pin state (`OwnerOnly` or `Pinned`).
    pub pin: PrincipalPolicyPin,
}

/// Reads one `principal_policy_checkpoints` row.
///
/// # Errors
/// Returns [`RepoError::Storage`] or [`RepoError::CorruptRow`].
pub fn get_principal_policy_checkpoint<S: StoragePort + ?Sized>(
    storage: &mut S,
    principal_type: &str,
    principal_id: &str,
) -> Result<Option<PrincipalPolicyCheckpoint>, RepoError> {
    let res = exec_sql(
        storage,
        r#"SELECT principal_type, principal_id, organization_id, version, state_hash, updated_at
           FROM "principal_policy_checkpoints"
           WHERE principal_type = ?1 AND principal_id = ?2"#,
        vec![
            SqlValue::Text(principal_type.to_owned()),
            SqlValue::Text(principal_id.to_owned()),
        ],
    )?;
    let Some(row) = res.rows.first() else {
        return Ok(None);
    };
    let version = opt_i64(row, "principal_policy_checkpoints", "version")?;
    let state_hash = opt_text(row, "principal_policy_checkpoints", "state_hash")?;
    let updated_at = opt_text(row, "principal_policy_checkpoints", "updated_at")?;
    let pin = match (version, state_hash, updated_at) {
        (None, None, None) => PrincipalPolicyPin::OwnerOnly,
        (Some(version), Some(state_hash), Some(updated_at)) => PrincipalPolicyPin::Pinned {
            version,
            state_hash,
            updated_at,
        },
        _ => {
            return Err(RepoError::CorruptRow {
                table: "principal_policy_checkpoints",
                column: "version",
                detail: "partially populated pin columns".to_owned(),
            });
        }
    };
    Ok(Some(PrincipalPolicyCheckpoint {
        principal_type: req_text(row, "principal_policy_checkpoints", "principal_type")?,
        principal_id: req_text(row, "principal_policy_checkpoints", "principal_id")?,
        organization_id: req_text(row, "principal_policy_checkpoints", "organization_id")?,
        pin,
    }))
}

/// Pins the immutable owning `organization_id` for a principal before any
/// policy version has been observed (creating an [`PrincipalPolicyPin::OwnerOnly`]
/// row when absent, or verifying ownership when already present).
///
/// # Errors
/// Returns [`RepoError::OwnershipMismatch`], [`RepoError::Storage`],
/// [`RepoError::Schema`], or [`RepoError::CorruptRow`].
pub fn pin_principal_policy_owner<S: StoragePort + ?Sized>(
    storage: &mut S,
    principal_type: &str,
    principal_id: &str,
    organization_id: &str,
) -> Result<PrincipalPolicyCheckpoint, RepoError> {
    let scope = format!("principal_policy:{principal_type}/{principal_id}");
    run_in_savepoint(storage, "pin_policy_owner", |tx| {
        if let Some(existing) = get_principal_policy_checkpoint(tx, principal_type, principal_id)? {
            if existing.organization_id != organization_id {
                return Err(RepoError::OwnershipMismatch {
                    scope,
                    expected_org: existing.organization_id,
                    actual_org: organization_id.to_owned(),
                });
            }
            return Ok(existing);
        }
        let _ = exec_sql(
            tx,
            r#"INSERT INTO "principal_policy_checkpoints"
                 (principal_type, principal_id, organization_id, version, state_hash, updated_at)
               VALUES (?1, ?2, ?3, NULL, NULL, NULL)"#,
            vec![
                SqlValue::Text(principal_type.to_owned()),
                SqlValue::Text(principal_id.to_owned()),
                SqlValue::Text(organization_id.to_owned()),
            ],
        )?;
        Ok(PrincipalPolicyCheckpoint {
            principal_type: principal_type.to_owned(),
            principal_id: principal_id.to_owned(),
            organization_id: organization_id.to_owned(),
            pin: PrincipalPolicyPin::OwnerOnly,
        })
    })
}

/// Advances a `principal_policy_checkpoints` pin monotonically while enforcing
/// immutable organization ownership.
///
/// # Errors
/// Returns [`RepoError::OwnershipMismatch`], [`RepoError::RollbackDetected`],
/// [`RepoError::EquivocationDetected`], [`RepoError::InvalidInput`], or
/// [`RepoError::Storage`].
pub fn advance_principal_policy_checkpoint<S: StoragePort + ?Sized>(
    storage: &mut S,
    principal_type: &str,
    principal_id: &str,
    organization_id: &str,
    version: i64,
    state_hash: &str,
    updated_at: &str,
) -> Result<PrincipalPolicyCheckpoint, RepoError> {
    if version < 1 {
        return Err(RepoError::InvalidInput(
            "principal policy checkpoint version must be >= 1".to_owned(),
        ));
    }
    let scope = format!("principal_policy:{principal_type}/{principal_id}");
    run_in_savepoint(storage, "advance_policy_cp", |tx| {
        if let Some(existing) = get_principal_policy_checkpoint(tx, principal_type, principal_id)? {
            if existing.organization_id != organization_id {
                return Err(RepoError::OwnershipMismatch {
                    scope,
                    expected_org: existing.organization_id,
                    actual_org: organization_id.to_owned(),
                });
            }
            if let PrincipalPolicyPin::Pinned {
                version: stored_version,
                state_hash: ref stored_hash,
                ..
            } = existing.pin
            {
                if version < stored_version {
                    return Err(RepoError::RollbackDetected {
                        scope,
                        stored_version,
                        candidate_version: version,
                    });
                }
                if version == stored_version {
                    if stored_hash != state_hash {
                        return Err(RepoError::EquivocationDetected {
                            scope,
                            detail: format!("version {stored_version} state hash mismatch"),
                        });
                    }
                    return Ok(existing);
                }
            }
        }
        let _ = exec_sql(
            tx,
            r#"INSERT INTO "principal_policy_checkpoints"
                 (principal_type, principal_id, organization_id, version, state_hash, updated_at)
               VALUES (?1, ?2, ?3, ?4, ?5, ?6)
               ON CONFLICT (principal_type, principal_id) DO UPDATE SET
                 version = excluded.version,
                 state_hash = excluded.state_hash,
                 updated_at = excluded.updated_at"#,
            vec![
                SqlValue::Text(principal_type.to_owned()),
                SqlValue::Text(principal_id.to_owned()),
                SqlValue::Text(organization_id.to_owned()),
                SqlValue::Integer(version),
                SqlValue::Text(state_hash.to_owned()),
                SqlValue::Text(updated_at.to_owned()),
            ],
        )?;
        Ok(PrincipalPolicyCheckpoint {
            principal_type: principal_type.to_owned(),
            principal_id: principal_id.to_owned(),
            organization_id: organization_id.to_owned(),
            pin: PrincipalPolicyPin::Pinned {
                version,
                state_hash: state_hash.to_owned(),
                updated_at: updated_at.to_owned(),
            },
        })
    })
}
