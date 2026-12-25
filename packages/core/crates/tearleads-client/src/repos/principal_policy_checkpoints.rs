//! SQLite repository for `principal_policy_checkpoints` monotonic ownership
//! and anti-rollback pins, re-exported through [`super::checkpoints`].

use crate::ports::{SqlRow, SqlValue, StoragePort};

use super::checkpoint_decisions::{
    PrincipalPolicyCheckpointDecision, PrincipalPolicyPinRef, PrincipalPolicyStateRef,
    decide_principal_policy_checkpoint_transition,
};
use super::restored_checkpoints::{VerifiedState, compare_with_restored_checkpoints};
use super::{RepoError, exec_sql, opt_i64, opt_text, req_text, run_in_savepoint};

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

impl PrincipalPolicyCheckpoint {
    const fn as_state_ref(&self) -> PrincipalPolicyStateRef<'_> {
        let pin = match &self.pin {
            PrincipalPolicyPin::OwnerOnly => PrincipalPolicyPinRef::OwnerOnly,
            PrincipalPolicyPin::Pinned {
                version,
                state_hash,
                ..
            } => PrincipalPolicyPinRef::Pinned {
                version: *version,
                state_hash: state_hash.as_str(),
            },
        };
        PrincipalPolicyStateRef {
            organization_id: self.organization_id.as_str(),
            pin,
        }
    }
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
    res.rows.first().map(checkpoint_from_row).transpose()
}

/// Reads every `principal_policy_checkpoints` row.
///
/// # Errors
/// Returns [`RepoError::Storage`] or [`RepoError::CorruptRow`].
pub fn list_principal_policy_checkpoints<S: StoragePort + ?Sized>(
    storage: &mut S,
) -> Result<Vec<PrincipalPolicyCheckpoint>, RepoError> {
    let res = exec_sql(
        storage,
        r#"SELECT principal_type, principal_id, organization_id, version, state_hash, updated_at
           FROM "principal_policy_checkpoints""#,
        Vec::new(),
    )?;
    res.rows.iter().map(checkpoint_from_row).collect()
}

fn checkpoint_from_row(row: &SqlRow) -> Result<PrincipalPolicyCheckpoint, RepoError> {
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
    Ok(PrincipalPolicyCheckpoint {
        principal_type: req_text(row, "principal_policy_checkpoints", "principal_type")?,
        principal_id: req_text(row, "principal_policy_checkpoints", "principal_id")?,
        organization_id: req_text(row, "principal_policy_checkpoints", "organization_id")?,
        pin,
    })
}

/// Pins the immutable owning `organization_id` for a principal before any
/// policy version has been observed (creating a [`PrincipalPolicyPin::OwnerOnly`]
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
        let existing = get_principal_policy_checkpoint(tx, principal_type, principal_id)?;
        let decision = decide_principal_policy_checkpoint_transition(
            existing
                .as_ref()
                .map(PrincipalPolicyCheckpoint::as_state_ref),
            PrincipalPolicyStateRef {
                organization_id,
                pin: PrincipalPolicyPinRef::OwnerOnly,
            },
        );
        match decision {
            PrincipalPolicyCheckpointDecision::OwnershipMismatch => {
                let expected_org = existing.map_or_else(String::new, |row| row.organization_id);
                return Err(RepoError::OwnershipMismatch {
                    scope,
                    expected_org,
                    actual_org: organization_id.to_owned(),
                });
            }
            PrincipalPolicyCheckpointDecision::KeepExisting => {
                let Some(row) = existing else {
                    return Err(RepoError::InvalidInput(
                        "unexpected KeepExisting decision without stored policy checkpoint"
                            .to_owned(),
                    ));
                };
                return Ok(row);
            }
            PrincipalPolicyCheckpointDecision::Advance => {}
            PrincipalPolicyCheckpointDecision::InvalidVersion
            | PrincipalPolicyCheckpointDecision::Rollback { .. }
            | PrincipalPolicyCheckpointDecision::Equivocation { .. } => {
                return Err(RepoError::invalid_input(
                    "unexpected versioned checkpoint decision for owner-only pin",
                ));
            }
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

/// [`advance_principal_policy_checkpoint_along`] for a state that need not be the newest one
/// of the server, without its history.
///
/// # Errors
/// Like [`advance_principal_policy_checkpoint_along`].
pub fn advance_principal_policy_checkpoint<S: StoragePort + ?Sized>(
    storage: &mut S,
    principal_type: &str,
    principal_id: &str,
    organization_id: &str,
    version: i64,
    state_hash: &str,
    updated_at: &str,
) -> Result<PrincipalPolicyCheckpoint, RepoError> {
    let verified = VerifiedState {
        object_kind: principal_type,
        object_id: principal_id,
        organization_id,
        position: version,
        hash: state_hash,
        is_newest: false,
        now_iso: updated_at,
    };
    advance_principal_policy_checkpoint_along(storage, &verified, |_| None)
}

/// Advances a `principal_policy_checkpoints` pin to `verified` monotonically while
/// enforcing immutable organization ownership.
///
/// Compares `verified` also with what a restored file says, which refuses nothing.
/// `shown_at` gives the state hash at an earlier version, if its history shows it.
///
/// # Errors
/// Returns [`RepoError::OwnershipMismatch`], [`RepoError::RollbackDetected`],
/// [`RepoError::EquivocationDetected`], [`RepoError::InvalidInput`], or
/// [`RepoError::Storage`].
pub fn advance_principal_policy_checkpoint_along<S: StoragePort + ?Sized>(
    storage: &mut S,
    verified: &VerifiedState<'_>,
    shown_at: impl Fn(i64) -> Option<String>,
) -> Result<PrincipalPolicyCheckpoint, RepoError> {
    let VerifiedState {
        object_kind: principal_type,
        object_id: principal_id,
        organization_id,
        position: version,
        hash: state_hash,
        ..
    } = *verified;
    if version < 1 {
        return Err(RepoError::invalid_input(
            "principal policy checkpoint version must be >= 1",
        ));
    }
    let scope = format!("principal_policy:{principal_type}/{principal_id}");
    run_in_savepoint(storage, "advance_policy_cp", |tx| {
        let existing = get_principal_policy_checkpoint(tx, principal_type, principal_id)?;
        let decision = decide_principal_policy_checkpoint_transition(
            existing
                .as_ref()
                .map(PrincipalPolicyCheckpoint::as_state_ref),
            PrincipalPolicyStateRef {
                organization_id,
                pin: PrincipalPolicyPinRef::Pinned {
                    version,
                    state_hash,
                },
            },
        );
        match decision {
            PrincipalPolicyCheckpointDecision::InvalidVersion => {
                return Err(RepoError::invalid_input(
                    "principal policy checkpoint version must be >= 1",
                ));
            }
            PrincipalPolicyCheckpointDecision::OwnershipMismatch => {
                let expected_org = existing.map_or_else(String::new, |row| row.organization_id);
                return Err(RepoError::OwnershipMismatch {
                    scope,
                    expected_org,
                    actual_org: organization_id.to_owned(),
                });
            }
            PrincipalPolicyCheckpointDecision::Rollback {
                stored_version,
                candidate_version,
            } => {
                return Err(RepoError::RollbackDetected {
                    scope,
                    stored_version,
                    candidate_version,
                });
            }
            PrincipalPolicyCheckpointDecision::Equivocation {
                version: stored_version,
            } => {
                return Err(RepoError::EquivocationDetected {
                    scope,
                    detail: format!("version {stored_version} state hash mismatch"),
                });
            }
            PrincipalPolicyCheckpointDecision::KeepExisting
            | PrincipalPolicyCheckpointDecision::Advance => {}
        }
        compare_with_restored_checkpoints(tx, verified, shown_at)?;
        if decision == PrincipalPolicyCheckpointDecision::KeepExisting {
            return existing.ok_or_else(|| {
                RepoError::invalid_input(
                    "unexpected KeepExisting decision without stored policy checkpoint",
                )
            });
        }
        write_checkpoint(tx, verified)
    })
}

fn write_checkpoint<S: StoragePort + ?Sized>(
    storage: &mut S,
    verified: &VerifiedState<'_>,
) -> Result<PrincipalPolicyCheckpoint, RepoError> {
    let _ = exec_sql(
        storage,
        r#"INSERT INTO "principal_policy_checkpoints"
             (principal_type, principal_id, organization_id, version, state_hash, updated_at)
           VALUES (?1, ?2, ?3, ?4, ?5, ?6)
           ON CONFLICT (principal_type, principal_id) DO UPDATE SET
             version = excluded.version,
             state_hash = excluded.state_hash,
             updated_at = excluded.updated_at"#,
        vec![
            SqlValue::Text(verified.object_kind.to_owned()),
            SqlValue::Text(verified.object_id.to_owned()),
            SqlValue::Text(verified.organization_id.to_owned()),
            SqlValue::Integer(verified.position),
            SqlValue::Text(verified.hash.to_owned()),
            SqlValue::Text(verified.now_iso.to_owned()),
        ],
    )?;
    Ok(PrincipalPolicyCheckpoint {
        principal_type: verified.object_kind.to_owned(),
        principal_id: verified.object_id.to_owned(),
        organization_id: verified.organization_id.to_owned(),
        pin: PrincipalPolicyPin::Pinned {
            version: verified.position,
            state_hash: verified.hash.to_owned(),
            updated_at: verified.now_iso.to_owned(),
        },
    })
}
