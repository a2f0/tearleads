//! Organization administration and Root administration imperative workflows
//! over `tearleads-client` I/O ports (`StoragePort`, `HttpPort`, `ClockPort`,
//! `RngPort`) and `tearleads-core` keying/PQC primitives.

pub mod granted_folders;
pub mod group_change_reads;
pub mod group_choice;
/// Authoring of one group change as the complete set of policies it commits.
pub mod group_commit;
mod group_commit_containers;
mod group_commit_directory;
mod group_commit_enrolment;
pub mod group_metadata;
/// Whether a new group's name is taken.
pub mod group_name_in_use;
/// When a group name that was not read is asked for again.
pub mod group_name_schedule;
/// The names of custom groups, read out of their signed policies.
pub mod group_names;
/// Authenticated JSON HTTP client with `GET`/`POST`/`PUT`/`DELETE` body support,
/// Bearer auth, API version tracking, and `202` principal-history preparation retry.
pub mod http;
/// Whether an organization's member keys should be looked at now.
pub mod key_look_schedule;
/// Verification of pending leave requests before the directory shows them.
pub mod leave_request_check;
/// What a look at an organization's member keys already read.
pub(crate) mod member_key_look;
pub mod metadata_container;
/// Organization billing workflows (status, history, management URL, trial, native
/// eligibility/claim, Stripe checkout/portal/cancel/plan change, presentation view).
#[cfg(feature = "billing")]
#[path = "org/org_billing.rs"]
pub mod org_billing;
#[cfg(feature = "billing")]
#[path = "org/org_billing_parse.rs"]
mod org_billing_parse;
/// Typed models for organization billing snapshots, history, eligibility, and Stripe plans.
#[cfg(feature = "billing")]
#[path = "org/org_billing_types.rs"]
pub mod org_billing_types;
/// Organization creation (`POST /organizations`), durable provisioning attempts,
/// and purged-organization replacement recovery.
#[path = "org/org_create.rs"]
pub mod org_create;
/// On-device SQLite organization data-usage measurement.
#[path = "org/org_device_usage.rs"]
pub(crate) mod org_device_usage;
/// Organization container share/revoke, profile & roster management, 2FA toggle,
/// and user memberships.
#[path = "org/org_grants.rs"]
pub mod org_grants;
/// Signed organization leave requests (authoring, verification, filing, withdrawal).
#[path = "org/org_leave.rs"]
pub mod org_leave;
/// Organization read-model v6 reconciler, committed-delta application, and snapshot reads.
#[path = "org/org_read_model.rs"]
pub mod org_read_model;
#[path = "org/org_read_model_apply.rs"]
mod org_read_model_apply;
#[path = "org/org_read_model_machine.rs"]
mod org_read_model_machine;
#[path = "org/org_read_model_parse.rs"]
mod org_read_model_parse;
/// Purged personal-organization replacement authorization signing, verification, and pinning.
#[path = "org/org_replacement.rs"]
pub mod org_replacement;
/// Organization data-usage snapshot sync, local snapshot reads, and pending blob deletions.
#[path = "org/org_usage.rs"]
pub mod org_usage;
/// Pending blob deletions wire parser and organization listing.
pub mod pending_blobs;
/// Personal-organization key rotation after device removal and surviving-device auto-flush.
#[path = "rotation/personal_org_rotation.rs"]
pub mod personal_org_rotation;
#[path = "rotation/personal_org_rotation_acks.rs"]
mod personal_org_rotation_acks;
#[path = "rotation/personal_org_rotation_rekey.rs"]
mod personal_org_rotation_rekey;
#[cfg(test)]
#[path = "rotation/personal_org_rotation_rekey_tests.rs"]
mod personal_org_rotation_rekey_tests;
#[path = "rotation/personal_org_rotation_remat.rs"]
mod personal_org_rotation_remat;
#[path = "rotation/personal_org_rotation_staged.rs"]
mod personal_org_rotation_staged;
#[path = "rotation/personal_org_rotation_trust.rs"]
mod personal_org_rotation_trust;
/// Paged principal & projection policy history verification and Merkle index persistence.
pub mod policy_history;
pub(crate) mod policy_history_bundle;
mod policy_history_catch_up;
/// A group's history, read by what its organization's policy says of it.
pub mod policy_history_directory;
pub(crate) mod policy_history_index_write;
/// Organization display policy history, directory payload hash verification, and diffs.
pub(crate) mod policy_history_org;
mod policy_history_page;
mod policy_history_page_cache;
mod policy_history_page_held;
#[cfg(test)]
pub(crate) use self::policy_history_page_held::persist_verified_organization_directories;
/// Zero-HTTP local-first verified policy history page snapshots.
pub mod policy_history_page_local;
/// Bounded-parallel group verification for foreground policy history page reads.
pub mod policy_history_page_parallel;
/// Resumable read of one page of policy history for display.
pub mod policy_history_page_step;
pub(crate) mod policy_history_persist;
pub(crate) mod policy_history_progress;
/// Merkle inclusion-proof resolution and entry verification against persisted history.
pub(crate) mod policy_history_proof;
pub(crate) mod policy_history_resume;
mod policy_history_signers;
#[cfg(test)]
mod policy_history_signers_tests;
mod policy_history_step;
mod policy_history_step_resume;
mod policy_history_walk;
/// Durable write-ahead journal for principal policy mutations with fail-closed recovery.
pub mod policy_journal;
mod policy_journal_codec;
/// Settles a saved group change that the server refused when it was sent again.
pub mod policy_journal_settlement;
/// Which members' keys have changed since a group's key was wrapped.
pub(crate) mod policy_member_keys;
/// Core principal policy authoring, ML-KEM-1024 envelope wrapping, and ML-DSA-87 signing.
pub mod policy_mutations;
/// Group container-grant policy mutations and organization directory successor builders.
pub(crate) mod policy_mutations_grants;
/// High-level principal policy builders (initial group/org, add/remove member, rotate key).
pub mod policy_mutations_ops;
mod policy_signer_identities;
pub mod policy_snapshot;
/// Principal policy wire types and v2 `OrganizationAuthorityDescriptor` codec.
pub mod policy_types;
/// Authenticated Root Admin API client covering all 18 `/root/*` endpoints with
/// fail-closed [`root::RootAdminContext`] gating.
#[path = "root/root.rs"]
pub mod root;
#[path = "root/root_http.rs"]
mod root_http;
/// Root Admin endpoints for ops-health, scheduled jobs/runs, RevenueCat, and audit trail.
#[path = "root/root_ops.rs"]
pub(crate) mod root_ops;
#[path = "root/root_ops_parse.rs"]
mod root_ops_parse;
/// Typed models for root admin ops-health reports and scheduled job/run inspection.
#[path = "root/root_ops_types.rs"]
pub mod root_ops_types;
#[path = "root/root_parse.rs"]
mod root_parse;
/// Typed models for root admin identities, organizations, usage, RevenueCat, and audit trail.
#[path = "root/root_types.rs"]
pub mod root_types;
#[path = "root/root_wire.rs"]
mod root_wire;
/// Transitive signed-roster vouching for unpinned share and group recipients.
pub mod roster_vouching;
mod roster_vouching_cache;
mod roster_vouching_history;
mod roster_vouching_session;
/// Shared-organization automatic stale group key-epoch rotation.
#[path = "rotation/shared_org_rotation.rs"]
pub mod shared_org_rotation;
#[path = "rotation/shared_org_rotation_current_groups.rs"]
mod shared_org_rotation_current_groups;
#[path = "rotation/shared_org_rotation_direct.rs"]
mod shared_org_rotation_direct;
#[path = "rotation/shared_org_rotation_direct_renewal.rs"]
mod shared_org_rotation_direct_renewal;
#[path = "rotation/shared_org_rotation_groups.rs"]
mod shared_org_rotation_groups;
#[path = "rotation/shared_org_rotation_members.rs"]
pub(crate) mod shared_org_rotation_members;
#[path = "rotation/shared_org_rotation_policies.rs"]
mod shared_org_rotation_policies;
#[path = "rotation/shared_org_rotation_refusals.rs"]
pub mod shared_org_rotation_refusals;
#[path = "rotation/shared_org_rotation_served_folder.rs"]
mod shared_org_rotation_served_folder;
pub(crate) mod wire;

#[cfg(test)]
pub(crate) mod tests;
