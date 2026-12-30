//! Verified provenance extraction and savepoint-atomic persistence helpers for
//! `blob_verified_attribution` and `container_verified_attribution` (`#4643` Phase 4b).
//!
//! Every helper in this module MUST be called ONLY AFTER cryptographic
//! signature, authorization, `VouchedUsers`, and anti-rollback verification
//! have succeeded.

use serde_json::Value;

pub(crate) mod access_records;
pub(crate) mod blob_records;

pub(super) fn opt_nonempty<'a>(obj: &'a Value, key: &str) -> Option<&'a str> {
    obj.get(key)
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
}

#[cfg(test)]
mod tests;
