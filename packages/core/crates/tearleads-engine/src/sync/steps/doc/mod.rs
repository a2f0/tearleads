/// Resumable step-phase state machine for `DocumentSync`.
pub mod step_doc;
pub(in crate::sync) mod step_doc_damaged_name;
pub(in crate::sync) mod step_doc_finalize;
#[cfg(test)]
pub(in crate::sync) mod step_doc_fixtures;
pub(in crate::sync) mod step_doc_key_trust;
pub(in crate::sync) mod step_doc_parse;
pub(in crate::sync) mod step_doc_pull;
pub(in crate::sync) mod step_doc_pull_apply;
pub(in crate::sync) mod step_doc_pull_batch;
pub(in crate::sync) mod step_doc_pull_dek;
pub(in crate::sync) mod step_doc_purge;
#[cfg(test)]
pub(in crate::sync) mod step_doc_purge_kept_tests;
#[cfg(test)]
pub(in crate::sync) mod step_doc_purge_security_tests;
#[cfg(test)]
pub(in crate::sync) mod step_doc_purge_tests;
pub(in crate::sync) mod step_doc_push;
pub(in crate::sync) mod step_doc_refused;
#[cfg(test)]
pub(in crate::sync) mod step_doc_refused_fixtures;
#[cfg(test)]
pub(in crate::sync) mod step_doc_refused_group_tests;
#[cfg(test)]
pub(in crate::sync) mod step_doc_refused_tests;
pub(in crate::sync) mod step_doc_settle;
/// Resumable read-only raw signed-history verification step machine.
pub mod step_doc_verify;
pub(in crate::sync) mod step_doc_verify_report;
