/// Verified document purge proof fetching, cryptographic verification, and terminal teardown.
pub mod purge;
pub(in crate::sync) mod purge_claim;
/// Wire HTTP request/response wrappers for fetching and submitting document purges.
pub(in crate::sync) mod purge_http;
/// Explicit JSON parsers for purge placement views, verified folder paths, and deletion proofs.
pub(in crate::sync) mod purge_parse;
pub(in crate::sync) mod purge_path;
/// Checks that a document is still where the user chose to delete it.
pub mod purge_placement;
#[cfg(test)]
pub(in crate::sync) mod purge_placement_tests;
/// One run of a confirmed permanent deletion.
pub mod purge_run;
/// What a confirmed permanent deletion covers, across all of its runs.
pub mod purge_selection;
pub(in crate::sync) mod purge_settle;
pub(in crate::sync) mod purge_signers;
pub(in crate::sync) mod purge_standing;
pub(in crate::sync) mod purge_types;
/// Explicit wire-JSON parsers for document purge proofs and manifest identities.
pub(in crate::sync) mod purge_wire;
#[cfg(test)]
pub(in crate::sync) mod purge_wire_tests;
#[cfg(test)]
pub(in crate::sync) mod purge_world;
#[cfg(test)]
pub(in crate::sync) mod purge_world_people;
