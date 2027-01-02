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
#[path = "refusals/refusals.rs"]
pub mod refusals;
/// Continuity roster, group, and folder-grant provisioning with pluggable [`roster::MemberRegistrar`].
#[path = "roster/roster.rs"]
pub mod roster;
/// Local/demo and online API Continuity seeding orchestrators and founding-seed check.
#[path = "runner/runner.rs"]
pub mod runner;
/// Continuity schema-v10 dataset model, manifest verification, and [`spec::SeedAssetSource`].
pub mod spec;
/// Strict Continuity schema-v10 specification validator.
pub mod validate;
/// `verify-seed` local and online content, placement, binding, and byte-level verifier.
#[path = "verify/verify.rs"]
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
#[path = "refusals/refusals_blocked.rs"]
mod refusals_blocked;
#[path = "refusals/refusals_local.rs"]
mod refusals_local;
#[path = "refusals/refusals_recovery.rs"]
mod refusals_recovery;
#[path = "refusals/refusals_remote.rs"]
mod refusals_remote;
#[path = "refusals/refusals_remote_helpers.rs"]
mod refusals_remote_helpers;
#[path = "refusals/refusals_writer.rs"]
mod refusals_writer;
mod resilience;
#[path = "roster/roster_admins.rs"]
mod roster_admins;
#[path = "roster/roster_commit.rs"]
mod roster_commit;
#[path = "roster/roster_grants.rs"]
mod roster_grants;
#[path = "roster/roster_profiles.rs"]
mod roster_profiles;
#[path = "roster/roster_rematerialize.rs"]
mod roster_rematerialize;
#[path = "runner/runner_local_additions.rs"]
mod runner_local_additions;
#[path = "runner/runner_local_containers.rs"]
mod runner_local_containers;
#[path = "runner/runner_local_docs.rs"]
mod runner_local_docs;
#[path = "runner/runner_local_links.rs"]
mod runner_local_links;
#[path = "runner/runner_local_owner.rs"]
mod runner_local_owner;
#[path = "runner/runner_local_v9.rs"]
mod runner_local_v9;
#[path = "runner/runner_online.rs"]
mod runner_online;
#[path = "runner/runner_online_attachments.rs"]
mod runner_online_attachments;
#[path = "runner/runner_online_attachments_reconcile.rs"]
mod runner_online_attachments_reconcile;
#[path = "runner/runner_online_docs.rs"]
mod runner_online_docs;
#[path = "runner/runner_online_folders.rs"]
mod runner_online_folders;
#[path = "runner/runner_online_owner.rs"]
mod runner_online_owner;
#[path = "runner/runner_online_purge.rs"]
mod runner_online_purge;
#[path = "runner/runner_online_steps.rs"]
mod runner_online_steps;
mod spec_decode;
mod spec_decode_folders;
mod spec_fields;
mod spec_load;
mod todo_resolve;
mod validate_calendar;
mod validate_folders;
#[path = "verify/verify_content.rs"]
mod verify_content;
#[path = "verify/verify_local_folders.rs"]
mod verify_local_folders;
#[path = "verify/verify_online.rs"]
mod verify_online;
#[path = "verify/verify_owner.rs"]
mod verify_owner;
mod writes;

#[cfg(test)]
#[path = "tests/tests_builder.rs"]
mod tests_builder;
#[cfg(test)]
#[path = "tests/tests_contacts_slot.rs"]
mod tests_contacts_slot;
#[cfg(test)]
#[path = "tests/tests_deterministic.rs"]
mod tests_deterministic;
#[cfg(test)]
#[path = "tests/tests_device_first_sync.rs"]
mod tests_device_first_sync;
#[cfg(test)]
#[path = "tests/tests_doc_recovery.rs"]
mod tests_doc_recovery;
#[cfg(test)]
#[path = "tests/tests_idempotency.rs"]
mod tests_idempotency;
#[cfg(test)]
#[path = "tests/tests_metadata_guards.rs"]
mod tests_metadata_guards;
#[cfg(test)]
#[path = "tests/tests_metadata_recovery.rs"]
mod tests_metadata_recovery;
#[cfg(test)]
#[path = "tests/tests_online.rs"]
mod tests_online;
#[cfg(test)]
#[path = "tests/tests_online_helpers.rs"]
mod tests_online_helpers;
#[cfg(test)]
#[path = "tests/tests_online_purge_founding.rs"]
mod tests_online_purge_founding;
#[cfg(test)]
#[path = "tests/tests_online_race_harness.rs"]
mod tests_online_race_harness;
#[cfg(test)]
#[path = "tests/tests_online_races.rs"]
mod tests_online_races;
#[cfg(test)]
#[path = "tests/tests_online_resume.rs"]
mod tests_online_resume;
#[cfg(test)]
#[path = "tests/tests_refusals.rs"]
mod tests_refusals;
#[cfg(test)]
#[path = "tests/tests_roster_profiles.rs"]
mod tests_roster_profiles;
#[cfg(test)]
#[path = "tests/tests_spec.rs"]
mod tests_spec;
#[cfg(test)]
#[path = "tests/tests_v10.rs"]
mod tests_v10;
#[cfg(test)]
#[path = "tests/tests_v9.rs"]
mod tests_v9;
#[cfg(test)]
#[path = "tests/tests_v9_external_shares.rs"]
mod tests_v9_external_shares;
#[cfg(test)]
#[path = "tests/tests_v9_folder_icons.rs"]
mod tests_v9_folder_icons;
#[cfg(test)]
#[path = "tests/tests_v9_helpers.rs"]
mod tests_v9_helpers;
#[cfg(test)]
#[path = "tests/tests_v9_hydration_guards.rs"]
mod tests_v9_hydration_guards;
#[cfg(test)]
#[path = "tests/tests_v9_owner_merge.rs"]
mod tests_v9_owner_merge;
#[cfg(test)]
#[path = "tests/tests_v9_repairs.rs"]
mod tests_v9_repairs;
#[cfg(test)]
#[path = "tests/tests_v9_round2.rs"]
mod tests_v9_round2;
#[cfg(test)]
#[path = "tests/tests_verify_local.rs"]
mod tests_verify_local;
#[cfg(test)]
#[path = "tests/tests_writes.rs"]
mod tests_writes;

pub use self::container_metadata::{
    ContainerDisplayTarget, push_created_container_display, validate_online_epoch1_contacts_key,
};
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

impl tearleads_client::repos::SavepointError for SeedError {
    fn is_storage_full(&self) -> bool {
        Self::is_storage_full(self)
    }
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
