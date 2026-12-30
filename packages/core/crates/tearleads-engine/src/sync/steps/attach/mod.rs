/// Resumable step-phase state machine for `AttachmentSync`.
pub mod step_attach;
pub(in crate::sync) mod step_attach_bind;
pub(in crate::sync) mod step_attach_detach;
pub(in crate::sync) mod step_attach_hydrate;
pub(in crate::sync) mod step_attach_hydrate_download;
pub(in crate::sync) mod step_attach_hydrate_missing;
#[cfg(test)]
pub(in crate::sync) mod step_attach_local_file_tests;
/// Resumable step-phase state machine for detached attachment grace-period recovery.
pub mod step_attach_recover;
pub(in crate::sync) mod step_attach_recover_candidate;
pub(in crate::sync) mod step_attach_recover_support;
#[cfg(test)]
pub(in crate::sync) mod step_attach_recover_tests;
pub(in crate::sync) mod step_attach_refused;
#[cfg(test)]
pub(in crate::sync) mod step_attach_refused_tests;
pub(in crate::sync) mod step_attach_repair;
pub(in crate::sync) mod step_attach_stage;
pub(in crate::sync) mod step_attach_upload;
pub(in crate::sync) mod step_attach_upload_retry;
