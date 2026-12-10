//! Pure, zero-allocation checkpoint transition decision helpers shared by
//! SQLite checkpoint repositories (`repos::checkpoints`) and `.tbu` v19
//! security-anchor backup merges (`backup::anchors`, `backup::anchors_terminal`).
//!
//! Keeping these transition rules pure and allocation-free allows both live
//! persistence/restore paths and direct Kani CBMC proof harnesses to verify
//! the exact same anti-rollback, owner-immutability, terminal-pin, and
//! same-epoch equivocation logic.

/// Pure decision for advancing or merging an `access_manifest_checkpoints` pin.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum AccessManifestCheckpointDecision {
    /// Candidate epoch is invalid (`< 1`).
    InvalidEpoch,
    /// Candidate advances past the stored checkpoint (or no pin existed).
    Advance,
    /// Candidate matches the stored epoch and manifest hash (idempotent no-op).
    KeepExisting,
    /// Candidate epoch is strictly below the stored epoch (`candidate < stored`).
    /// Repository advances refuse this as rollback; monotonic backup merges
    /// retain the higher stored checkpoint.
    Rollback {
        /// Stored checkpoint epoch.
        stored_epoch: i64,
        /// Lower candidate epoch.
        candidate_epoch: i64,
    },
    /// Candidate matches the stored epoch with a conflicting manifest hash.
    Equivocation {
        /// Conflicting epoch.
        epoch: i64,
    },
}

/// Evaluates a monotonic `access_manifest_checkpoints` transition without
/// heap allocation.
#[must_use]
pub fn decide_access_manifest_checkpoint_transition(
    existing: Option<(i64, &str)>,
    candidate_epoch: i64,
    candidate_hash: &str,
) -> AccessManifestCheckpointDecision {
    if candidate_epoch < 1 {
        return AccessManifestCheckpointDecision::InvalidEpoch;
    }
    let Some((stored_epoch, stored_hash)) = existing else {
        return AccessManifestCheckpointDecision::Advance;
    };
    if candidate_epoch < stored_epoch {
        return AccessManifestCheckpointDecision::Rollback {
            stored_epoch,
            candidate_epoch,
        };
    }
    if candidate_epoch == stored_epoch {
        if candidate_hash != stored_hash {
            return AccessManifestCheckpointDecision::Equivocation {
                epoch: stored_epoch,
            };
        }
        return AccessManifestCheckpointDecision::KeepExisting;
    }
    AccessManifestCheckpointDecision::Advance
}

/// Borrowed pin state of a `principal_policy_checkpoints` row for pure
/// transition decisions.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PrincipalPolicyPinRef<'a> {
    /// Only organization ownership is pinned (no policy version yet).
    OwnerOnly,
    /// Verified policy head version and state hash.
    Pinned {
        /// Monotonic policy head version (`>= 1`).
        version: i64,
        /// Hex SHA-256 state hash pinned at `version`.
        state_hash: &'a str,
    },
}

/// Borrowed view of a stored or candidate `principal_policy_checkpoints` row.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct PrincipalPolicyStateRef<'a> {
    /// Immutable owning organization id.
    pub organization_id: &'a str,
    /// Closed pin state (`OwnerOnly` or `Pinned`).
    pub pin: PrincipalPolicyPinRef<'a>,
}

/// Pure decision for advancing, pinning, or merging a
/// `principal_policy_checkpoints` row.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PrincipalPolicyCheckpointDecision {
    /// Candidate pinned version is invalid (`< 1`).
    InvalidVersion,
    /// Candidate organization does not match the immutable stored owner.
    OwnershipMismatch,
    /// Candidate advances the stored checkpoint (initial insert,
    /// `OwnerOnly -> Pinned`, or strictly newer `version > stored_version`).
    Advance,
    /// Existing checkpoint already covers candidate (identical pin, or an
    /// `OwnerOnly` candidate with matching owner).
    KeepExisting,
    /// Candidate version is strictly below the stored pinned version.
    /// Repository advances refuse this as rollback; monotonic backup merges
    /// retain the higher stored pin.
    Rollback {
        /// Stored pinned policy version.
        stored_version: i64,
        /// Lower candidate version.
        candidate_version: i64,
    },
    /// Candidate matches the stored pinned version with a conflicting state hash.
    Equivocation {
        /// Conflicting policy version.
        version: i64,
    },
}

/// Evaluates a monotonic `principal_policy_checkpoints` transition while
/// enforcing immutable organization ownership, without heap allocation.
#[must_use]
pub fn decide_principal_policy_checkpoint_transition(
    existing: Option<PrincipalPolicyStateRef<'_>>,
    candidate: PrincipalPolicyStateRef<'_>,
) -> PrincipalPolicyCheckpointDecision {
    if let PrincipalPolicyPinRef::Pinned { version, .. } = candidate.pin
        && version < 1
    {
        return PrincipalPolicyCheckpointDecision::InvalidVersion;
    }
    let Some(stored) = existing else {
        return PrincipalPolicyCheckpointDecision::Advance;
    };
    if stored.organization_id != candidate.organization_id {
        return PrincipalPolicyCheckpointDecision::OwnershipMismatch;
    }
    let PrincipalPolicyPinRef::Pinned {
        version: candidate_version,
        state_hash: candidate_hash,
    } = candidate.pin
    else {
        return PrincipalPolicyCheckpointDecision::KeepExisting;
    };
    let PrincipalPolicyPinRef::Pinned {
        version: stored_version,
        state_hash: stored_hash,
    } = stored.pin
    else {
        return PrincipalPolicyCheckpointDecision::Advance;
    };
    if candidate_version < stored_version {
        return PrincipalPolicyCheckpointDecision::Rollback {
            stored_version,
            candidate_version,
        };
    }
    if candidate_version == stored_version {
        if stored_hash != candidate_hash {
            return PrincipalPolicyCheckpointDecision::Equivocation {
                version: stored_version,
            };
        }
        return PrincipalPolicyCheckpointDecision::KeepExisting;
    }
    PrincipalPolicyCheckpointDecision::Advance
}

/// Borrowed view of immutable fields on a `document_purge_checkpoints` pin.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct DocumentPurgeCheckpointRef<'a> {
    /// Owning organization id.
    pub organization_id: &'a str,
    /// Bound document manifest hash.
    pub document_manifest_hash: &'a str,
    /// Verified purge event hash.
    pub purge_event_hash: &'a str,
}

/// Pure decision for recording or merging a terminal
/// `document_purge_checkpoints` pin.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum DocumentPurgeCheckpointDecision {
    /// No stored pin existed; record the candidate terminal pin.
    Record,
    /// Identical terminal pin already exists (idempotent no-op).
    KeepExisting,
    /// Candidate conflicts with the stored immutable terminal pin.
    Equivocation,
}

/// Evaluates a terminal `document_purge_checkpoints` transition without heap
/// allocation.
#[must_use]
pub fn decide_document_purge_checkpoint_transition(
    existing: Option<DocumentPurgeCheckpointRef<'_>>,
    candidate: DocumentPurgeCheckpointRef<'_>,
) -> DocumentPurgeCheckpointDecision {
    let Some(stored) = existing else {
        return DocumentPurgeCheckpointDecision::Record;
    };
    if stored == candidate {
        DocumentPurgeCheckpointDecision::KeepExisting
    } else {
        DocumentPurgeCheckpointDecision::Equivocation
    }
}
