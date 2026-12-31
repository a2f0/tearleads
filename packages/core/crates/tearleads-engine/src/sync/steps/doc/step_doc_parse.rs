//! Explicit wire-JSON parsing boundary for document sync step machines
//! (`sync/steps/doc/`): content-key bundles, DEK log epoch slices, batch pull
//! response decoding, and verified document projection field extraction.

use serde_json::Value;
use tearleads_core::canonical::StringMap;

use crate::sync::SyncError;
use crate::sync::documents::document_stale_heal_support::{
    req_field, verified_link_set_manifest_hash,
};
use crate::sync::documents::document_sync_types::MAX_DOCUMENT_PULL_BATCH_ITEMS;
use crate::sync::documents::document_sync_wire::parse_document_sync_response;
use crate::sync::held_placements::VerifiedDocumentHeadRef;
use crate::sync::proj::projections_logs_parse::DocumentDekLogEpochWire;
use crate::sync::projections::parse_document_dek_log_epochs;
use crate::sync::runner::executor_doc_purge::read_bundle_epoch;
use crate::sync::steps::doc::step_doc_pull_batch::{CachedExtraPull, PrimaryBatchOutcome};
use crate::sync::steps::policy::step_projection_checkpoints::{
    linked_folder_leaf_id, linked_folder_paths,
};

/// Borrowed wire JSON view over one document `contentKeyBundle` object.
#[derive(Clone, Copy)]
#[repr(transparent)]
pub(in crate::sync) struct ContentKeyBundleWire<'a>(&'a Value);

impl<'a> ContentKeyBundleWire<'a> {
    /// Wraps a decoded `contentKeyBundle` JSON value.
    #[must_use]
    pub(in crate::sync) const fn from_wire(bundle: &'a Value) -> Self {
        Self(bundle)
    }

    /// Borrows `contentKeyBundle` from a verified document projection, if present.
    #[must_use]
    pub(in crate::sync) fn from_head(head: VerifiedDocumentHeadRef<'a>) -> Option<Self> {
        head.as_projection().get("contentKeyBundle").map(Self)
    }

    /// Borrows the required `contentKeyBundle` from a verified document projection.
    pub(in crate::sync) fn require_from_head(
        head: VerifiedDocumentHeadRef<'a>,
    ) -> Result<Self, SyncError> {
        Self::from_head(head)
            .ok_or_else(|| SyncError::protocol("doc projection missing contentKeyBundle"))
    }

    /// Returns the underlying JSON value for downstream keying/keyring helpers.
    #[must_use]
    pub(in crate::sync) const fn as_raw(self) -> &'a Value {
        self.0
    }

    /// Parses the positive `contentKeyEpoch` (`u32`), if present and in range.
    #[must_use]
    pub(in crate::sync) fn epoch_u32(self) -> Option<u32> {
        read_bundle_epoch_u32(self.0)
    }

    /// Returns the non-empty `contentKeyCommitment` string, if present.
    #[must_use]
    pub(in crate::sync) fn commitment(self) -> Option<&'a str> {
        read_bundle_commitment(self.0)
    }

    /// Returns the required `contentKeyCommitment` string.
    pub(in crate::sync) fn require_commitment(self) -> Result<&'a str, SyncError> {
        req_field(self.0, "contentKeyCommitment", "contentKeyBundle")
    }

    /// Returns the optional `targets` JSON array for DEK unwrapping.
    #[must_use]
    pub(in crate::sync) fn targets_array(self) -> Option<&'a Vec<Value>> {
        self.0.get("targets").and_then(Value::as_array)
    }

    /// Returns the optional `sealedKeyring` JSON value.
    #[must_use]
    pub(in crate::sync) fn sealed_keyring(self) -> Option<&'a Value> {
        self.0.get("sealedKeyring")
    }

    /// Serializes the bundle into JSON text for SQLite pin persistence.
    pub(in crate::sync) fn to_json_string(self) -> Result<String, SyncError> {
        serde_json::to_string(self.0)
            .map_err(|err| SyncError::Protocol(format!("serialize content_key_bundle: {err}")))
    }
}

/// Borrowed slice of pulled historical `contentKeyBundle` wire JSON objects.
#[derive(Clone, Copy)]
#[repr(transparent)]
pub(in crate::sync) struct ContentKeyBundlesWire<'a>(&'a [Value]);

impl<'a> ContentKeyBundlesWire<'a> {
    /// Wraps a slice of historical `contentKeyBundle` wire JSON objects.
    #[must_use]
    pub(in crate::sync) const fn from_wire(bundles: &'a [Value]) -> Self {
        Self(bundles)
    }

    /// Returns `true` when there are no older bundles to verify.
    #[must_use]
    pub(in crate::sync) const fn is_empty(self) -> bool {
        self.0.is_empty()
    }

    /// Returns the raw wire slice for bundle signature verification.
    #[must_use]
    pub(in crate::sync) const fn as_slice(self) -> &'a [Value] {
        self.0
    }
}

/// Borrowed slice of fetched document DEK-log epoch wire JSON objects.
#[derive(Clone, Copy)]
#[repr(transparent)]
pub(in crate::sync) struct DekLogEpochsWire<'a>(&'a [Value]);

impl<'a> DekLogEpochsWire<'a> {
    /// Wraps a slice of wire JSON DEK-log epoch entries.
    #[must_use]
    pub(in crate::sync) const fn from_wire(epochs: &'a [Value]) -> Self {
        Self(epochs)
    }

    /// Parses the wire slice into typed [`DocumentDekLogEpochWire`] records.
    pub(in crate::sync) fn parse_epochs(self) -> Result<Vec<DocumentDekLogEpochWire>, SyncError> {
        parse_document_dek_log_epochs(self.0)
    }
}

/// Parses a positive `u32` `contentKeyEpoch` from a raw bundle JSON value.
#[must_use]
pub(in crate::sync) fn read_bundle_epoch_u32(bundle: &Value) -> Option<u32> {
    bundle
        .get("contentKeyEpoch")
        .and_then(Value::as_u64)
        .filter(|&e| e >= 1)
        .and_then(|e| u32::try_from(e).ok())
}

/// Reads a non-empty `contentKeyCommitment` string from a raw bundle JSON value.
#[must_use]
pub(in crate::sync) fn read_bundle_commitment(bundle: &Value) -> Option<&str> {
    bundle
        .get("contentKeyCommitment")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
}

/// Extracts `(first_linked_container_id, organization_id)` from a verified
/// document projection for placeholder row creation.
#[must_use]
pub(in crate::sync) fn placeholder_projection_fields(
    head: VerifiedDocumentHeadRef<'_>,
) -> (Option<&str>, Option<&str>) {
    let raw = head.as_projection();
    let container_id = raw
        .pointer("/documentManifest/state/linkedContainerIds")
        .and_then(Value::as_array)
        .and_then(|arr| arr.first())
        .and_then(Value::as_str);
    let organization_id = raw
        .pointer("/documentManifest/state/organizationId")
        .and_then(Value::as_str);
    (container_id, organization_id)
}

/// Collects signed `documentManifest.state.linkedContainerIds` from a verified head.
#[must_use]
pub(in crate::sync) fn signed_linked_folder_ids(head: VerifiedDocumentHeadRef<'_>) -> Vec<&str> {
    head.as_projection()
        .pointer("/documentManifest/state/linkedContainerIds")
        .and_then(Value::as_array)
        .map(|folders| folders.iter().filter_map(Value::as_str).collect())
        .unwrap_or_default()
}

/// Whether every `linkedContainerIds` entry in `head`'s signed document manifest
/// has a matching verified path served in `authorizingContainerPaths` or
/// `linkedContainerPublicPaths`.
#[inline(never)]
#[must_use]
pub(in crate::sync) fn all_linked_folders_served(head: VerifiedDocumentHeadRef<'_>) -> bool {
    let raw = head.as_projection();
    let Some(linked) = raw
        .pointer("/documentManifest/state/linkedContainerIds")
        .and_then(Value::as_array)
    else {
        return true;
    };
    for cid in linked.iter().filter_map(Value::as_str) {
        let mut found = false;
        for folder in linked_folder_paths(raw) {
            if linked_folder_leaf_id(folder) == Some(cid) {
                found = true;
                break;
            }
        }
        if !found {
            return false;
        }
    }
    true
}

/// Borrowed fields parsed from a verified document projection to initialize a
/// stale-heal DEK-log fetch.
pub(in crate::sync) struct ParsedStaleHealInit<'a> {
    pub(in crate::sync) organization_id: &'a str,
    pub(in crate::sync) stale_bundle: ContentKeyBundleWire<'a>,
    pub(in crate::sync) stale_epoch: u32,
    pub(in crate::sync) stale_commitment: &'a str,
    pub(in crate::sync) link_set_manifest_hash: &'a str,
    pub(in crate::sync) expected_target_hash: &'a str,
}

/// Parses the required document manifest, content-key bundle, and KEK target
/// fields from a verified document head for stale-heal push initialization.
pub(in crate::sync) fn parse_stale_heal_init(
    head: VerifiedDocumentHeadRef<'_>,
) -> Result<ParsedStaleHealInit<'_>, SyncError> {
    let proj = head.as_projection();
    let doc_state = proj
        .get("documentManifest")
        .and_then(|m| m.get("state"))
        .ok_or_else(|| SyncError::protocol("documentManifest missing state"))?;
    let organization_id = req_field(doc_state, "organizationId", "documentManifest.state")?;
    let stale_bundle = proj
        .get("contentKeyBundle")
        .map(ContentKeyBundleWire)
        .ok_or_else(|| SyncError::protocol("document projection missing contentKeyBundle"))?;
    let kek_targets = proj
        .get("documentKekTargets")
        .ok_or_else(|| SyncError::protocol("document projection missing documentKekTargets"))?;
    let stale_epoch = read_bundle_epoch(proj)?;
    let stale_commitment = stale_bundle.require_commitment()?;
    let link_set_manifest_hash = verified_link_set_manifest_hash(proj, kek_targets)?;
    let expected_target_hash =
        req_field(kek_targets, "documentKeyTargetHash", "documentKekTargets")?;
    Ok(ParsedStaleHealInit {
        organization_id,
        stale_bundle,
        stale_epoch,
        stale_commitment,
        link_set_manifest_hash,
        expected_target_hash,
    })
}

/// Decodes a `POST /documents/pulls/query` batch pull JSON response into the
/// primary document outcome plus any valid prefetched sibling document pulls.
#[inline(never)]
pub(super) fn decode_batch_pull_results(
    resp: &Value,
    primary_doc_id: &str,
    primary_epoch: u32,
    expected_extras: &StringMap<(Option<String>, u32)>,
) -> Result<(PrimaryBatchOutcome, Vec<CachedExtraPull>), SyncError> {
    let raw_results = resp
        .get("results")
        .and_then(Value::as_array)
        .filter(|a| !a.is_empty() && a.len() <= MAX_DOCUMENT_PULL_BATCH_ITEMS)
        .ok_or_else(|| SyncError::protocol("document pulls response missing results"))?;
    let mut primary = PrimaryBatchOutcome::Deferred;
    let mut extras = Vec::new();
    for entry in raw_results {
        let Some(doc_id) = entry
            .get("documentId")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
        else {
            continue;
        };
        if doc_id == primary_doc_id {
            if let Some(sync_val) = entry.get("sync") {
                primary = PrimaryBatchOutcome::Sync(Box::new(parse_document_sync_response(
                    sync_val,
                    primary_doc_id,
                    primary_epoch,
                )?));
            } else if let Some(fail_val) = entry.get("failure") {
                let status = fail_val.get("status").and_then(Value::as_u64);
                let code = fail_val
                    .get("body")
                    .and_then(|b| b.get("code"))
                    .and_then(Value::as_str);
                if status == Some(409) && code == Some("document_sync_state_stale") {
                    primary = PrimaryBatchOutcome::Stale;
                }
            }
        } else if let Some((cursor, epoch)) = expected_extras.get(doc_id)
            && let Some(sync_val) = entry.get("sync")
            && let Ok(parsed) = parse_document_sync_response(sync_val, doc_id, *epoch)
        {
            extras.push((doc_id.to_owned(), cursor.clone(), *epoch, parsed));
        }
    }
    Ok((primary, extras))
}

#[cfg(test)]
#[path = "step_doc_parse_tests.rs"]
mod tests;
