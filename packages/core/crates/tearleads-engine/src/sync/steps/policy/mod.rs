pub(in crate::sync) mod parse;
pub(in crate::sync) mod step_policy_warmup;
pub(in crate::sync) mod step_policy_warmup_authority;
pub(in crate::sync) mod step_policy_warmup_founders;
pub(in crate::sync) mod step_policy_warmup_pages;
#[cfg(test)]
pub(in crate::sync) mod step_policy_warmup_pages_tests;
#[cfg(test)]
pub(in crate::sync) mod step_policy_warmup_resume_tests;
pub(in crate::sync) mod step_policy_warmup_verify;
pub(in crate::sync) mod step_projection;
/// Monotonic projection checkpoint enforcement and security incident recording.
pub mod step_projection_checkpoints;
pub(in crate::sync) mod step_projection_codec;
#[cfg(test)]
pub(in crate::sync) mod step_projection_race_tests;
pub(in crate::sync) mod step_projection_signers;
#[cfg(test)]
pub(in crate::sync) mod step_refused_group_removal_tests;
/// Mid-session self device-chain and key-epoch refresh sub-machine.
pub mod step_self_keys;
#[cfg(test)]
pub(in crate::sync) mod step_self_keys_tests;
