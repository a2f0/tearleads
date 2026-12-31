//! Wire-boundary parsers for container birth-manifest lineage and root/system
//! reconciliation targets consumed by `local_root_reconcile`.
//!
//! These parsers only decode JSON structure without verifying signatures;
//! cryptographic verification remains the responsibility of callers.

use serde_json::Value;
use tearleads_core::canonical::StringMap;

/// Borrowed lineage and topology fields decoded from one container manifest
/// bundle JSON object, alongside a reference to the underlying JSON bundle for
/// callers that also inspect event/body payloads. Does not imply cryptographic
/// verification on its own.
#[derive(Debug, Clone, Copy)]
pub(crate) struct ContainerLineageBundle<'a> {
    pub(crate) manifest_hash: Option<&'a str>,
    pub(crate) has_state: bool,
    pub(crate) container_id: Option<&'a str>,
    pub(crate) organization_id: Option<&'a str>,
    pub(crate) parent_container_id: Option<&'a str>,
    pub(crate) system_slot: Option<&'a str>,
    pub(crate) previous_manifest_hash: Option<&'a str>,
    pub(crate) epoch: Option<u64>,
    pub(crate) has_event: bool,
    pub(crate) event_type: Option<&'a str>,
    pub(crate) signer_user_id: Option<&'a str>,
    raw: &'a Value,
}

impl<'a> ContainerLineageBundle<'a> {
    /// Returns the underlying container manifest bundle JSON (verified only if
    /// the caller verified the source projection or stored bundle).
    #[must_use]
    pub(crate) const fn raw(self) -> &'a Value {
        self.raw
    }
}

/// Parsed `ContainerWriterProjection` path and hash-indexed history bundles
/// for root and system container reconciliation checks.
#[derive(Debug)]
pub struct ParsedContainerProjectionLineage<'a> {
    pub(crate) path: Option<Vec<ContainerLineageBundle<'a>>>,
    pub(crate) bundles_by_hash: StringMap<ContainerLineageBundle<'a>>,
}

/// Parses one container manifest bundle JSON object into its borrowed lineage
/// and topology view.
#[inline(never)]
#[must_use]
pub(crate) fn parse_container_lineage_bundle(bundle: &Value) -> ContainerLineageBundle<'_> {
    let manifest_hash = bundle.get("manifestHash").and_then(Value::as_str);
    let state = bundle.get("state");
    let signed_event = bundle.get("event").and_then(|e| e.get("event").or(Some(e)));
    ContainerLineageBundle {
        manifest_hash,
        has_state: state.is_some(),
        container_id: state
            .and_then(|s| s.get("containerId"))
            .and_then(Value::as_str),
        organization_id: state
            .and_then(|s| s.get("organizationId"))
            .and_then(Value::as_str),
        parent_container_id: state
            .and_then(|s| s.get("parentContainerId"))
            .and_then(Value::as_str),
        system_slot: state
            .and_then(|s| s.get("systemSlot"))
            .and_then(Value::as_str),
        previous_manifest_hash: state
            .and_then(|s| s.get("previousManifestHash"))
            .and_then(Value::as_str),
        epoch: state.and_then(|s| s.get("epoch")).and_then(Value::as_u64),
        has_event: signed_event.is_some(),
        event_type: signed_event
            .and_then(|ev| ev.get("eventType"))
            .and_then(Value::as_str),
        signer_user_id: signed_event
            .and_then(|ev| ev.get("signerUserId"))
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty()),
        raw: bundle,
    }
}

/// Parses all container manifest bundles carried by a
/// `ContainerWriterProjection` (`path` and `containerKeks[*].containerManifestHistory`).
#[inline(never)]
#[must_use]
pub fn parse_container_projection_lineage(
    projection: &Value,
) -> ParsedContainerProjectionLineage<'_> {
    let mut bundles_by_hash = StringMap::new();
    let path = projection.get("path").and_then(Value::as_array).map(|arr| {
        arr.iter()
            .map(|bundle| {
                let parsed = parse_container_lineage_bundle(bundle);
                if let Some(mh) = parsed.manifest_hash {
                    let _ = bundles_by_hash.insert(mh.to_owned(), parsed);
                }
                parsed
            })
            .collect()
    });
    if let Some(keks) = projection.get("containerKeks").and_then(Value::as_array) {
        for level in keks {
            if let Some(hist) = level
                .get("containerManifestHistory")
                .and_then(Value::as_array)
            {
                for bundle in hist {
                    let parsed = parse_container_lineage_bundle(bundle);
                    if let Some(mh) = parsed.manifest_hash {
                        let _ = bundles_by_hash.insert(mh.to_owned(), parsed);
                    }
                }
            }
        }
    }
    ParsedContainerProjectionLineage {
        path,
        bundles_by_hash,
    }
}

/// Parses a `manifestHash -> Value` map of stored verified container bundles
/// into borrowed lineage views.
#[inline(never)]
#[must_use]
pub(crate) fn parse_lineage_bundle_map(
    bundles: &StringMap<Value>,
) -> StringMap<ContainerLineageBundle<'_>> {
    bundles
        .iter()
        .map(|(hash, bundle)| (hash.clone(), parse_container_lineage_bundle(bundle)))
        .collect()
}

/// Parses a `manifestHash -> &Value` map of verified container bundles into
/// borrowed lineage views.
#[inline(never)]
#[must_use]
pub(crate) fn parse_lineage_bundle_ref_map<'a>(
    bundles: &StringMap<&'a Value>,
) -> StringMap<ContainerLineageBundle<'a>> {
    bundles
        .iter()
        .map(|(hash, bundle)| (hash.clone(), parse_container_lineage_bundle(bundle)))
        .collect()
}
