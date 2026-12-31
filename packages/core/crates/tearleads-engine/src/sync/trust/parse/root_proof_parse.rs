//! Explicit wire-JSON parsing boundary for personal root-key-signed epoch-1
//! `container.create` proofs in [`crate::sync::trust::session_root::proof`].

use serde_json::Value;
use tearleads_core::canonical::StringMap;

use crate::sync::SyncError;
use crate::sync::crawl::local_root_reconcile::{
    collect_projection_bundles_by_hash, trace_create_manifest_bundle,
};
use crate::sync::steps::repair::step_repair_parse::VerifiedContainerProjectionRef;

/// Borrowed wire-JSON `(event, body)` pair for a candidate epoch-1 `container.create` proof.
#[derive(Debug, Clone, Copy)]
pub(crate) struct CreateEventAndBodyWire<'a> {
    event: &'a Value,
    body: &'a Value,
}

impl<'a> CreateEventAndBodyWire<'a> {
    /// Extracts `(event, body)` from a container creation wire request JSON object.
    #[must_use]
    pub(crate) fn from_request_json(request_json: &'a Value) -> Option<Self> {
        Some(Self {
            event: request_json.get("event")?,
            body: request_json.get("body")?,
        })
    }

    /// Returns the non-empty `signerUserId` on `event`, if present.
    #[must_use]
    pub(in crate::sync) fn signer_user_id(self) -> Option<&'a str> {
        self.event
            .get("signerUserId")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
    }

    /// Serializes `(event, body)` into canonical JSON strings for `PersonalRootProof`.
    ///
    /// # Errors
    /// Returns [`SyncError::Protocol`] if serialization fails.
    pub(in crate::sync) fn serialize_pair(self) -> Result<(String, String), SyncError> {
        let event_json = serde_json::to_string(self.event)
            .map_err(|err| SyncError::Protocol(format!("serialize root proof event: {err}")))?;
        let body_json = serde_json::to_string(self.body)
            .map_err(|err| SyncError::Protocol(format!("serialize root proof body: {err}")))?;
        Ok((event_json, body_json))
    }
}

/// Extracts the epoch-1 `container.create` `(event, body)` pair from a verified
/// root container projection, returning `None` if `projection` is not a single-level
/// root path or its birth event cannot be traced.
#[must_use]
pub(in crate::sync) fn extract_root_birth_from_projection<'a>(
    projection: VerifiedContainerProjectionRef<'a>,
    root_id: &str,
) -> Option<CreateEventAndBodyWire<'a>> {
    let raw = projection.as_value();
    let [root_bundle] = raw.get("path")?.as_array()?.as_slice() else {
        return None;
    };
    let bundles_by_hash = collect_projection_bundles_by_hash(raw);
    let birth = trace_create_manifest_bundle(root_bundle, &bundles_by_hash, root_id).ok()?;
    let event_obj = birth.get("event")?;
    Some(CreateEventAndBodyWire {
        event: event_obj.get("event")?,
        body: event_obj.get("body")?,
    })
}

/// Extracts the epoch-1 `container.create` `(event, body)` pair from locally stored
/// verified manifest bundles keyed by `manifestHash`.
#[must_use]
pub(in crate::sync) fn extract_root_birth_from_stored_bundles<'a>(
    head_hash: &str,
    bundles: &'a StringMap<Value>,
    root_id: &str,
) -> Option<CreateEventAndBodyWire<'a>> {
    let head = bundles.get(head_hash)?;
    let bundles_ref: StringMap<&Value> = bundles.iter().map(|(k, v)| (k.clone(), v)).collect();
    let birth = trace_create_manifest_bundle(head, &bundles_ref, root_id).ok()?;
    let event_obj = birth.get("event")?;
    Some(CreateEventAndBodyWire {
        event: event_obj.get("event")?,
        body: event_obj.get("body")?,
    })
}

#[cfg(test)]
#[path = "root_proof_parse_tests.rs"]
mod tests;
