//! Continuity and demo dataset seeding, deterministic identifier/key
//! derivation, multi-document CRDT builder across all 26 document kinds,
//! roster/group-grant provisioning, `verify-seed` verifier, and
//! `seed-sync-refusals` fixture generator.

/// Relative calendar date resolution and tracker measurement wall-clock normalization.
pub mod calendar_resolve;
/// Deterministic HMAC-SHA256, HKDF-SHA256, and SHA-256 seed IDs, member recovery
/// keys, system slots, and re-exported `derive_stable_document_id`.
pub mod deterministic;
/// Multi-document CRDT seeding builder across all 26 kinds and signed `POST /documents` plans.
pub mod document_builder;
/// Continuity document/folder/group projections, slot resolution, and `continuitySeedTag`.
pub mod documents;
/// Online provisioning of inbound peer-organization shared folders (`spec.external_shares`).
pub mod external_shares;
/// Insertion-order-preserving JSON value and serializer for bit-exact `seedTag` parity.
pub(crate) mod ordered_json;
/// Deterministic local and remote `seed-sync-refusals` fixture generator.
pub mod refusals;
/// Continuity roster, group, and folder-grant provisioning with pluggable [`roster::MemberRegistrar`].
pub mod roster;
/// Local/demo and online API Continuity seeding orchestrators and founding-seed check.
pub mod runner;
/// Continuity schema-v10 dataset model, manifest verification, and [`spec::SeedAssetSource`].
pub mod spec;
/// Strict Continuity schema-v10 specification validator.
pub mod validate;
/// `verify-seed` local and online content, placement, binding, and byte-level verifier.
pub mod verify;

mod container_metadata;
mod container_metadata_pull;
mod container_metadata_pull_keys;
mod container_metadata_retry;
mod container_metadata_trash;
mod document_create_plan;
mod document_local_helpers;
mod document_local_persist;
mod document_online_recovery;
mod documents_prepare;
mod documents_v9;
mod held_containers;
pub(crate) mod owner_merge;
mod refusals_blocked;
mod refusals_local;
mod refusals_recovery;
mod refusals_remote;
mod refusals_remote_helpers;
mod resilience;
mod roster_admins;
mod roster_commit;
mod roster_grants;
mod roster_profiles;
mod roster_rematerialize;
mod runner_local_additions;
mod runner_local_containers;
mod runner_local_docs;
mod runner_local_links;
mod runner_local_owner;
mod runner_local_v9;
mod runner_online;
mod runner_online_attachments;
mod runner_online_attachments_reconcile;
mod runner_online_docs;
mod runner_online_folders;
mod runner_online_owner;
mod runner_online_purge;
mod runner_online_steps;
mod spec_decode;
mod spec_decode_folders;
mod spec_load;
mod todo_resolve;
mod validate_calendar;
mod validate_folders;
mod verify_content;
mod verify_local_folders;
mod verify_online;
mod verify_owner;

#[cfg(test)]
mod tests_builder;
#[cfg(test)]
mod tests_contacts_slot;
#[cfg(test)]
mod tests_deterministic;
#[cfg(test)]
mod tests_device_first_sync;
#[cfg(test)]
mod tests_doc_recovery;
#[cfg(test)]
mod tests_idempotency;
#[cfg(test)]
mod tests_metadata_guards;
#[cfg(test)]
mod tests_metadata_recovery;
#[cfg(test)]
mod tests_online;
#[cfg(test)]
mod tests_online_purge_founding;
#[cfg(test)]
mod tests_online_race_harness;
#[cfg(test)]
mod tests_online_races;
#[cfg(test)]
mod tests_online_resume;
#[cfg(test)]
mod tests_refusals;
#[cfg(test)]
mod tests_roster_profiles;
#[cfg(test)]
mod tests_spec;
#[cfg(test)]
mod tests_v10;
#[cfg(test)]
mod tests_v9;
#[cfg(test)]
mod tests_v9_external_shares;
#[cfg(test)]
mod tests_v9_folder_icons;
#[cfg(test)]
mod tests_v9_helpers;
#[cfg(test)]
mod tests_v9_hydration_guards;
#[cfg(test)]
mod tests_v9_owner_merge;
#[cfg(test)]
mod tests_v9_repairs;
#[cfg(test)]
mod tests_v9_round2;
#[cfg(test)]
mod tests_verify_local;

pub use self::container_metadata::validate_online_epoch1_contacts_key;
pub use self::runner_local_v9::prepare_org_profile_rename_delta;

use tearleads_client::repos::RepoError;
use thiserror::Error;

use crate::blobs::BlobError;
use crate::crdt::EngineCrdtError;
use crate::sync::SyncError;

/// Unified error type returned by Continuity seeding, verification, and refusal helpers.
#[derive(Debug, Error)]
pub enum SeedError {
    /// Continuity `seed.json` failed JSON parsing or schema/semantic validation.
    #[error("invalid seed specification: {0}")]
    InvalidSpec(String),
    /// Missing, invalid, empty, or manifest-mismatched fixture asset.
    #[error("seed asset error: {0}")]
    Asset(String),
    /// Cryptographic derivation (HMAC, HKDF, BIP-39) failed.
    #[error("seed crypto error: {0}")]
    Crypto(String),
    /// Built document failed `tearleads-client::projectors::project_document_state` validation.
    #[error("seeded document {key} ({kind}) failed projector validation: {issues}")]
    ProjectorValidation {
        /// Continuity document positional key.
        key: String,
        /// Document kind.
        kind: String,
        /// Formatted validation issue summary.
        issues: String,
    },
    /// `verify-seed` detected missing, misplaced, or tampered content/attachments.
    #[error("seed verification failed: {0}")]
    VerificationFailed(String),
    /// Loro CRDT runtime failure.
    #[error(transparent)]
    Crdt(#[from] EngineCrdtError),
    /// Local SQLite repository failure.
    #[error(transparent)]
    Repo(#[from] RepoError),
    /// Encrypted blob store failure.
    #[error(transparent)]
    Blob(#[from] BlobError),
    /// Online sync/admin transport or cryptographic verification failure.
    #[error(transparent)]
    Sync(#[from] SyncError),
}

impl SeedError {
    /// Returns `true` when this error stems from exhausted local disk space or
    /// browser storage quota.
    #[must_use]
    pub fn is_storage_full(&self) -> bool {
        matches!(self, Self::Repo(e) if e.is_storage_full())
            || matches!(self, Self::Blob(e) if e.is_storage_full())
            || matches!(self, Self::Sync(e) if e.is_storage_full())
    }
}
