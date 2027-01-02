//! Explicit wire-JSON decoding and parsing boundary for signed container
//! deletion proofs (`sync/projections/deletion.rs`).

use serde_json::Value;
use tearleads_client::repos::container_attribution::{
    VerifiedAccessEventAttributionRecord, VerifiedAccessObjectKind,
};
use tearleads_core::canonical::StringMap;

use super::deletion::DeletedFolder;
use crate::sync::SyncError;
use crate::sync::deletions::purge_wire::{ManifestIdentity, parse_manifest_identity};
use crate::sync::projections_wire::BatchEvidence;
use crate::sync::provenance::access_records::{RawAccessEventRef, extract_access_event_from_raw};
use crate::sync::step_projection_checkpoints::collect_container_projection_links;
use crate::sync::transport::fields_parse::{req_str, req_value};

/// Decodes the proof that the server sent for `container_id` into the form of a folder.
/// The event that deleted it is in `deletion`, in the form of a signed state.
pub(in crate::sync) fn decode_deletion(
    container_id: &str,
    wire: &Value,
    evidence: &mut BatchEvidence<'_>,
) -> Result<Value, SyncError> {
    const DELETION: &str = "container deletion";
    let part = |name: &str| req_value(wire, name, DELETION);
    let organization_id = req_str(wire, "organizationId", DELETION)?;
    let path = evidence.bundles(part("path")?, "container deletion manifests")?;
    let history = part("containerManifestHistory")?;
    let history = evidence.bundles(history, "container deletion manifests")?;
    let history = crate::json_obj! { "containerManifestHistory": history };
    let event = crate::json_obj! { "event": part("event")?, "body": part("body")? };
    Ok(crate::json_obj! {
        "containerId": container_id,
        "organizationId": organization_id,
        "path": path,
        "containerKeks": crate::json_arr![history],
        "policyEvidence": evidence.policy_evidence(organization_id)?,
        "deletion": crate::json_obj! { "event": event },
    })
}

/// Lazy borrowed view over a verified folder deletion proof for
/// [`super::deletion::compare_deletion`].
///
/// Path entries are parsed on demand by index so earlier-entry organization,
/// rollback, or equivocation contradictions still return [`SyncError::Keying`]
/// before inspecting any malformed trailing entry.
#[derive(Debug, Clone, Copy)]
#[repr(transparent)]
pub(in crate::sync) struct VerifiedFolderDeletionRef<'a>(&'a Value);

impl<'a> VerifiedFolderDeletionRef<'a> {
    /// Wraps an already-verified folder deletion proof JSON object.
    #[must_use]
    pub(in crate::sync) const fn from_verified(deletion: &'a Value) -> Self {
        Self(deletion)
    }

    fn raw_path(self) -> &'a [Value] {
        self.0
            .get("path")
            .and_then(Value::as_array)
            .map_or(&[][..], Vec::as_slice)
    }

    /// Number of bundles in `path`.
    #[must_use]
    pub(super) fn path_len(self) -> usize {
        self.raw_path().len()
    }

    /// Parses the borrowed manifest identity at `index` in `path`.
    pub(super) fn path_entry(
        self,
        index: usize,
    ) -> Option<Result<ManifestIdentity<'a>, SyncError>> {
        self.raw_path()
            .get(index)
            .map(|bundle| parse_manifest_identity(bundle, "containerId"))
    }

    /// Collects `(previousManifestHash, epoch)` lineage links from `path` and history.
    #[must_use]
    pub(super) fn collect_links(self) -> StringMap<(Option<String>, i64)> {
        let mut links = StringMap::new();
        collect_container_projection_links(self.0, &mut links);
        links
    }

    /// Extracts the terminal `container.delete` provenance record for `folder`.
    #[must_use]
    pub(super) fn delete_event(
        self,
        folder: &DeletedFolder,
    ) -> Option<VerifiedAccessEventAttributionRecord> {
        self.0.pointer("/deletion/event").and_then(|ev_wrap| {
            let event = ev_wrap.get("event")?;
            extract_access_event_from_raw(&RawAccessEventRef {
                object_kind: VerifiedAccessObjectKind::Container,
                organization_id: &folder.organization_id,
                object_id: &folder.id,
                epoch: 0,
                manifest_hash: None,
                event_hash: ev_wrap.get("eventHash").and_then(Value::as_str),
                event,
                body: ev_wrap.get("body"),
            })
        })
    }
}

#[cfg(test)]
#[path = "deletion_parse_tests.rs"]
mod tests;
