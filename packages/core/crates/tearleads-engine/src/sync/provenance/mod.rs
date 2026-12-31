//! Verified provenance extraction and savepoint-atomic persistence helpers for
//! `blob_verified_attribution` and `container_verified_attribution` (`#4643` Phase 4b).
//!
//! Every helper in this module MUST be called ONLY AFTER cryptographic
//! signature, authorization, `VouchedUsers`, and anti-rollback verification
//! have succeeded.

pub(crate) mod access_records;
pub(crate) mod blob_records;
pub(crate) mod provenance_parse;

#[cfg(test)]
mod tests;
