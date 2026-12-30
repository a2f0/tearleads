pub(in crate::sync) mod attach;
pub(in crate::sync) mod doc;
pub(in crate::sync) mod policy;
pub(in crate::sync) mod repair;

/// Target-neutral HTTP builders and progress types for resumable sync step machines.
pub mod step_http;
pub(in crate::sync) mod step_key_logs;
#[cfg(test)]
pub(in crate::sync) mod step_machine_attach_security_tests;
#[cfg(test)]
pub(in crate::sync) mod step_machine_detach_policy_security_tests;
#[cfg(test)]
pub(in crate::sync) mod step_machine_http_tests;
#[cfg(test)]
pub(in crate::sync) mod step_machine_repair_fixture;
#[cfg(test)]
pub(in crate::sync) mod step_machine_repair_fixture_levels;
#[cfg(test)]
pub(in crate::sync) mod step_machine_repair_tests;
#[cfg(test)]
pub(in crate::sync) mod step_machine_tests;
