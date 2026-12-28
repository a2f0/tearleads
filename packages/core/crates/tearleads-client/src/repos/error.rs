//! Domain and persistence errors returned by client SQLite repositories.

use thiserror::Error;

use crate::ports::PortError;
use crate::schema::SchemaError;

/// Boxed payload for [`RepoError::RollbackDetected`].
#[derive(Debug, Clone, PartialEq, Eq, Error)]
#[error("rollback detected for {scope}: stored {stored_version}, candidate {candidate_version}")]
pub struct RollbackDetectedError {
    /// Human-readable scope identifier.
    pub scope: String,
    /// Highest previously verified version/epoch.
    pub stored_version: i64,
    /// Lower candidate version/epoch that was refused.
    pub candidate_version: i64,
}

/// Boxed payload for [`RepoError::EquivocationDetected`].
#[derive(Debug, Clone, PartialEq, Eq, Error)]
#[error("equivocation detected for {scope}: {detail}")]
pub struct EquivocationDetectedError {
    /// Human-readable scope identifier.
    pub scope: String,
    /// Description of the conflicting fields.
    pub detail: String,
}

/// Boxed payload for [`RepoError::OwnershipMismatch`].
#[derive(Debug, Clone, PartialEq, Eq, Error)]
#[error("organization ownership mismatch for {scope}: expected {expected_org}, got {actual_org}")]
pub struct OwnershipMismatchError {
    /// Human-readable scope identifier.
    pub scope: String,
    /// Pinned owning organization id.
    pub expected_org: String,
    /// Conflicting caller organization id.
    pub actual_org: String,
}

/// Boxed payload for [`RepoError::FalseGroupPolicy`].
#[derive(Debug, Clone, PartialEq, Eq, Error)]
#[error("the stored policy of group {group_id} is not the one of its organization")]
pub struct FalseGroupPolicyError {
    /// Organization that owns the group.
    pub organization_id: String,
    /// Group whose stored policy is false.
    pub group_id: String,
}

/// Boxed payload for [`RepoError::CorruptRow`].
#[derive(Debug, Clone, PartialEq, Eq, Error)]
#[error("corrupt row in {table}.{column}: {detail}")]
pub struct CorruptRowError {
    /// Table name.
    pub table: &'static str,
    /// Column name.
    pub column: &'static str,
    /// Description of the malformed value.
    pub detail: String,
}

/// Boxed payload for [`RepoError::SavepointRollbackFailed`].
#[derive(Debug, Clone, PartialEq, Eq, Error)]
#[error("savepoint rollback failed ({rollback}) after error: {inner}")]
pub struct SavepointRollbackFailedError {
    /// Stringified inner repository error that triggered rollback.
    pub inner: String,
    /// Underlying SQLite failure from `ROLLBACK TO` / `RELEASE`.
    pub rollback: PortError,
}

/// Domain and persistence errors returned by client SQLite repositories.
#[derive(Debug, Clone, PartialEq, Eq, Error)]
pub enum RepoError {
    /// Underlying [`StoragePort`](crate::ports::StoragePort) failure.
    #[error(transparent)]
    Storage(#[from] PortError),
    /// Schema migration or savepoint failure.
    #[error(transparent)]
    Schema(Box<SchemaError>),
    /// Caller provided invalid arguments or violated a repository precondition.
    #[error("invalid repository input: {0}")]
    InvalidInput(String),
    /// Optimistic CAS or lifecycle transition conflict.
    #[error("repository conflict: {0}")]
    Conflict(String),
    /// Server or caller attempted to move a monotonic checkpoint backward.
    #[error(transparent)]
    RollbackDetected(Box<RollbackDetectedError>),
    /// Conflicting state or identity observed at the same epoch/version or on an
    /// immutable terminal pin.
    #[error(transparent)]
    EquivocationDetected(Box<EquivocationDetectedError>),
    /// Attempted cross-organization write against a principal owned by another org.
    #[error(transparent)]
    OwnershipMismatch(Box<OwnershipMismatchError>),
    /// A stored group policy that is not the one of the group's organization.
    #[error(transparent)]
    FalseGroupPolicy(Box<FalseGroupPolicyError>),
    /// Stored SQLite row had an unexpected column type or missing column.
    #[error(transparent)]
    CorruptRow(Box<CorruptRowError>),
    /// Rolling back or releasing a savepoint failed after an inner error.
    #[error(transparent)]
    SavepointRollbackFailed(Box<SavepointRollbackFailedError>),
}

#[cfg(target_pointer_width = "32")]
const _: () = assert!(std::mem::size_of::<RepoError>() <= 16);

impl From<SchemaError> for RepoError {
    #[inline(never)]
    fn from(err: SchemaError) -> Self {
        Self::Schema(Box::new(err))
    }
}

impl RepoError {
    /// Returns `true` when this error stems from exhausted local disk space or
    /// browser storage quota.
    #[must_use]
    pub const fn is_storage_full(&self) -> bool {
        match self {
            Self::Storage(err) => err.is_storage_full(),
            Self::Schema(err) => err.is_storage_full(),
            Self::SavepointRollbackFailed(err) => err.rollback.is_storage_full(),
            _ => false,
        }
    }

    /// Returns `true` when this error means the enclosing SQLite transaction
    /// may have been aborted or corrupted (`SavepointRollbackFailed` or
    /// `StorageFull`), so best-effort nested savepoint callers must propagate
    /// the error instead of continuing.
    #[must_use]
    pub const fn aborts_outer_transaction(&self) -> bool {
        matches!(self, Self::SavepointRollbackFailed(_)) || self.is_storage_full()
    }

    /// Constructs [`RepoError::InvalidInput`] out-of-line to avoid inlining
    /// `String::from` at every validation call site in release WASM builds.
    #[inline(never)]
    #[must_use]
    pub fn invalid_input(message: &str) -> Self {
        Self::InvalidInput(message.to_owned())
    }

    #[inline(never)]
    fn corrupt_row_owned(table: &'static str, column: &'static str, detail: String) -> Self {
        Self::CorruptRow(Box::new(CorruptRowError {
            table,
            column,
            detail,
        }))
    }

    /// Constructs [`RepoError::CorruptRow`] out-of-line.
    #[must_use]
    pub fn corrupt_row(
        table: &'static str,
        column: &'static str,
        detail: impl Into<String>,
    ) -> Self {
        Self::corrupt_row_owned(table, column, detail.into())
    }

    #[inline(never)]
    fn rollback_detected_owned(scope: String, stored_version: i64, candidate_version: i64) -> Self {
        Self::RollbackDetected(Box::new(RollbackDetectedError {
            scope,
            stored_version,
            candidate_version,
        }))
    }

    /// Constructs [`RepoError::RollbackDetected`] out-of-line.
    #[must_use]
    pub fn rollback_detected(
        scope: impl Into<String>,
        stored_version: i64,
        candidate_version: i64,
    ) -> Self {
        Self::rollback_detected_owned(scope.into(), stored_version, candidate_version)
    }

    #[inline(never)]
    fn equivocation_detected_owned(scope: String, detail: String) -> Self {
        Self::EquivocationDetected(Box::new(EquivocationDetectedError { scope, detail }))
    }

    /// Constructs [`RepoError::EquivocationDetected`] out-of-line.
    #[must_use]
    pub fn equivocation_detected(scope: impl Into<String>, detail: impl Into<String>) -> Self {
        Self::equivocation_detected_owned(scope.into(), detail.into())
    }

    #[inline(never)]
    fn ownership_mismatch_owned(scope: String, expected_org: String, actual_org: String) -> Self {
        Self::OwnershipMismatch(Box::new(OwnershipMismatchError {
            scope,
            expected_org,
            actual_org,
        }))
    }

    /// Constructs [`RepoError::OwnershipMismatch`] out-of-line.
    #[must_use]
    pub fn ownership_mismatch(
        scope: impl Into<String>,
        expected_org: impl Into<String>,
        actual_org: impl Into<String>,
    ) -> Self {
        Self::ownership_mismatch_owned(scope.into(), expected_org.into(), actual_org.into())
    }

    #[inline(never)]
    fn false_group_policy_owned(organization_id: String, group_id: String) -> Self {
        Self::FalseGroupPolicy(Box::new(FalseGroupPolicyError {
            organization_id,
            group_id,
        }))
    }

    /// Constructs [`RepoError::FalseGroupPolicy`] out-of-line.
    #[must_use]
    pub fn false_group_policy(
        organization_id: impl Into<String>,
        group_id: impl Into<String>,
    ) -> Self {
        Self::false_group_policy_owned(organization_id.into(), group_id.into())
    }

    /// Constructs [`RepoError::SavepointRollbackFailed`] out-of-line.
    #[inline(never)]
    #[must_use]
    pub fn savepoint_rollback_failed(inner: String, rollback: PortError) -> Self {
        Self::SavepointRollbackFailed(Box::new(SavepointRollbackFailedError { inner, rollback }))
    }
}
