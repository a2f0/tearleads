/// Challenge-response authentication and immutable user-identity pinning.
pub mod auth;
/// User device-chain verification, anti-rollback checkpointing, and key-epoch recovery.
pub mod device_chain;
/// In-memory verified device-chain history (`ChainHistory`) and unpinned identity validation.
pub mod device_chain_history;
pub(crate) mod device_chain_step;
pub(in crate::sync) mod device_chain_warmup;
pub(crate) mod device_keys;
pub(in crate::sync) mod group_owners;
#[cfg(test)]
pub(in crate::sync) mod group_owners_tests;
pub(in crate::sync) mod held_people;
#[cfg(test)]
pub(crate) mod held_people_fixtures;
#[cfg(test)]
pub(in crate::sync) mod invented_signer_batch_tests;
#[cfg(test)]
pub(in crate::sync) mod invented_signer_policy_tests;
#[cfg(test)]
pub(in crate::sync) mod invented_signer_policy_v2_tests;
#[cfg(test)]
pub(in crate::sync) mod invented_signer_round2_tests;
#[cfg(test)]
pub(in crate::sync) mod invented_signer_tests;
pub(crate) mod named_identity;
#[path = "admins/organization_admins.rs"]
pub(in crate::sync) mod organization_admins;
#[cfg(test)]
#[path = "admins/organization_admins_directory_tests.rs"]
pub(in crate::sync) mod organization_admins_directory_tests;
#[cfg(test)]
#[path = "admins/organization_admins_folder_fixtures.rs"]
pub(in crate::sync) mod organization_admins_folder_fixtures;
#[cfg(test)]
#[path = "admins/organization_admins_folder_tests.rs"]
pub(in crate::sync) mod organization_admins_folder_tests;
#[cfg(test)]
#[path = "admins/organization_admins_held_tests.rs"]
pub(in crate::sync) mod organization_admins_held_tests;
#[cfg(test)]
#[path = "admins/organization_admins_other_org_tests.rs"]
pub(in crate::sync) mod organization_admins_other_org_tests;
#[cfg(test)]
#[path = "admins/organization_admins_tests.rs"]
pub(in crate::sync) mod organization_admins_tests;
pub(crate) mod parse;
pub(in crate::sync) mod people_with_newer_keys;
/// Principal policy bundle sync, signature verification, and monotonic checkpointing.
pub mod principal_sync;
pub(in crate::sync) mod principal_sync_fetch;
pub(in crate::sync) mod principal_sync_resume;
pub mod recipient_checkpoints;
#[cfg(test)]
pub(crate) mod recite_test_fixtures;
#[cfg(test)]
pub(in crate::sync) mod recite_wiring_tests;
#[path = "founders/root_founders.rs"]
pub(crate) mod root_founders;
pub(in crate::sync) mod served_organization;
#[cfg(test)]
pub(in crate::sync) mod served_organization_rule_tests;
#[cfg(test)]
pub(in crate::sync) mod served_organization_server;
#[cfg(test)]
pub(in crate::sync) mod served_organization_tests;
/// The root of an organization, as this install has verified it.
pub mod session_root;
#[cfg(test)]
pub(crate) mod signed_policy_fixture;
/// Online Gate 3 transparency pin capture, `X-Tearleads-Known-Checkpoints`, and
/// atomic proof-enforcement gate shared by sync/auth workflows.
#[path = "transparency/transparency_gate.rs"]
pub mod transparency_gate;
#[cfg(test)]
pub(crate) mod unread_people_tests;
/// Resumable verified fetch and pin of a user's root identity.
pub mod user_identity_step;
pub(crate) mod vouched_users;
#[cfg(test)]
pub(in crate::sync) mod wave8b_more_tests;
#[cfg(test)]
pub(in crate::sync) mod wave8b_policy_tests;
#[cfg(test)]
pub(in crate::sync) mod wave8b_protocol_tests;
#[cfg(test)]
pub(in crate::sync) mod wave8b_recite_tests;
#[cfg(test)]
pub(in crate::sync) mod wave8b_security_tests;
