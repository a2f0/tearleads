//! Anti-rollback checkpoints for verified user device chains
//! (`user_device_chain_checkpoints`).

use crate::ports::StoragePort;

use super::{
    RepoError, TableRow, WritableRow, exec_sql, req_text, run_in_savepoint, text_binds,
    writable_row,
};

/// Anti-rollback pin for verified user device chains in
/// `user_device_chain_checkpoints`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct UserDeviceChainCheckpoint {
    /// Canonical API trust domain URL.
    pub identity_trust_domain: String,
    /// User id whose device chain was verified.
    pub user_id: String,
    /// Root signing key fingerprint (hex SHA-256).
    pub root_signing_key_fingerprint: String,
    /// Root recovery/encapsulation key fingerprint (hex SHA-256).
    pub root_recovery_key_fingerprint: String,
    /// Highest verified chain version (`>= 1`).
    pub version: i64,
    /// Hex SHA-256 state hash pinned at `version`.
    pub state_hash: String,
    /// ISO-8601 timestamp when written.
    pub updated_at: String,
}

writable_row! { UserDeviceChainCheckpoint in "user_device_chain_checkpoints" =>
    identity_trust_domain, user_id, root_signing_key_fingerprint,
    root_recovery_key_fingerprint, version, state_hash, updated_at
}

/// Reads one `user_device_chain_checkpoints` row by full root identity key.
///
/// # Errors
/// Returns [`RepoError::Storage`] or [`RepoError::CorruptRow`].
pub fn get_user_device_chain_checkpoint<S: StoragePort + ?Sized>(
    storage: &mut S,
    identity_trust_domain: &str,
    user_id: &str,
    root_signing_key_fingerprint: &str,
    root_recovery_key_fingerprint: &str,
) -> Result<Option<UserDeviceChainCheckpoint>, RepoError> {
    UserDeviceChainCheckpoint::first(
        storage,
        "WHERE identity_trust_domain = ?1
           AND user_id = ?2
           AND root_signing_key_fingerprint = ?3
           AND root_recovery_key_fingerprint = ?4",
        text_binds(&[
            identity_trust_domain,
            user_id,
            root_signing_key_fingerprint,
            root_recovery_key_fingerprint,
        ]),
    )
}

/// Reads the user and the state hash of every `user_device_chain_checkpoints` row.
///
/// # Errors
/// Returns [`RepoError::Storage`] or [`RepoError::CorruptRow`].
pub fn list_user_device_chain_heads<S: StoragePort + ?Sized>(
    storage: &mut S,
) -> Result<Vec<(String, String)>, RepoError> {
    const TABLE: &str = "user_device_chain_checkpoints";
    let sql = r#"SELECT user_id, state_hash FROM "user_device_chain_checkpoints""#;
    let res = exec_sql(storage, sql, Vec::new())?;
    let head = |row| {
        Ok((
            req_text(row, TABLE, "user_id")?,
            req_text(row, TABLE, "state_hash")?,
        ))
    };
    res.rows.iter().map(head).collect()
}

/// What starts the scope of every refusal about somebody's device chain.
const DEVICE_CHAIN_SCOPE: &str = "user_device_chain:";

/// The scope of a refusal about the device chain of `user_id`.
#[must_use]
pub fn device_chain_scope(origin: &str, user_id: &str) -> String {
    format!("{DEVICE_CHAIN_SCOPE}{origin}/{user_id}")
}

/// Whether a refusal with this `scope` is about somebody's device chain.
#[must_use]
pub fn is_device_chain_scope(scope: &str) -> bool {
    scope.starts_with(DEVICE_CHAIN_SCOPE)
}

/// Monotonically advances a `user_device_chain_checkpoints` pin, rejecting
/// rollbacks and same-version equivocation.
///
/// An advance clears `verified_progress`, the chain the TypeScript resolver
/// stores for the checkpoint it replaces: a stored chain must be the chain of
/// the checkpoint beside it, and this writer holds none to store.
///
/// # Errors
/// Returns [`RepoError::RollbackDetected`], [`RepoError::EquivocationDetected`],
/// [`RepoError::InvalidInput`], or [`RepoError::Storage`].
pub fn advance_user_device_chain_checkpoint<S: StoragePort + ?Sized>(
    storage: &mut S,
    candidate: &UserDeviceChainCheckpoint,
) -> Result<UserDeviceChainCheckpoint, RepoError> {
    if candidate.version < 1 {
        return Err(RepoError::invalid_input(
            "user device chain checkpoint version must be >= 1",
        ));
    }
    let scope = device_chain_scope(&candidate.identity_trust_domain, &candidate.user_id);
    run_in_savepoint(storage, "advance_device_chain_cp", |tx| {
        if let Some(existing) = get_user_device_chain_checkpoint(
            tx,
            &candidate.identity_trust_domain,
            &candidate.user_id,
            &candidate.root_signing_key_fingerprint,
            &candidate.root_recovery_key_fingerprint,
        )? {
            if candidate.version < existing.version {
                return Err(RepoError::rollback_detected(
                    scope,
                    existing.version,
                    candidate.version,
                ));
            }
            if candidate.version == existing.version {
                if candidate.state_hash != existing.state_hash {
                    return Err(RepoError::equivocation_detected(
                        scope,
                        format!("version {} state hash mismatch", existing.version),
                    ));
                }
                return Ok(existing);
            }
        }
        candidate.insert(
            tx,
            "ON CONFLICT (
               identity_trust_domain, user_id, root_signing_key_fingerprint,
               root_recovery_key_fingerprint
             ) DO UPDATE SET
               version = excluded.version,
               state_hash = excluded.state_hash,
               updated_at = excluded.updated_at,
               verified_progress = NULL",
        )?;
        Ok(candidate.clone())
    })
}
