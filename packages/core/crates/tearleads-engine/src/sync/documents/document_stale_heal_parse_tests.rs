//! Unit tests for [`super`] stale document heal JSON parsers and typed views.
#![allow(clippy::unwrap_used, clippy::indexing_slicing)]

use serde_json::json;

use super::{
    ParsedBundleStaleness, is_content_key_bundle_stale, parse_active_bundle,
    parse_bundle_staleness_input, parse_inline_dek_history, parse_refreshed_frontier_input,
    parse_stale_content_key_bundle,
};
use crate::sync::SyncError;

fn minimal_projection(
    doc_mh: &str,
    bundle_link_mh: &str,
    bundle_target_mh: &str,
    kek_link_mh: &str,
) -> serde_json::Value {
    json!({
        "documentId": "doc-1",
        "documentManifest": {
            "manifestHash": doc_mh,
            "state": {
                "organizationId": "org-1",
                "linkedContainerIds": ["ctr-1"],
            }
        },
        "authorizingContainerPaths": [{
            "path": [{
                "manifestHash": "mh-head",
                "state": {
                    "containerId": "ctr-1",
                    "containerKeyEpochId": "cke-1",
                    "containerKeyPublicKey": "AAAA",
                }
            }],
            "containerKeks": [{
                "containerId": "ctr-1",
                "containerKeyEpoch": 2,
                "containerKeyEpochId": "cke-1",
            }]
        }],
        "contentKeyBundle": {
            "contentKeyEpoch": 3,
            "contentKeyCommitment": "comm-3",
            "linkSetManifestHash": bundle_link_mh,
            "targets": [{
                "containerId": "ctr-1",
                "containerManifestHash": bundle_target_mh,
                "containerKeyEpochId": "cke-1",
                "containerKeyEpoch": 2,
                "wrappedKey": "wk-1",
                "wrappingMetadata": { "kemCipherText": "ct-1" },
            }],
            "sealedKeyring": { "iv": "iv-1", "sealed": "sealed-1" },
            "predecessorBridge": {
                "predecessorCommitment": "comm-2",
                "iv": "biv-1",
                "wrappedKey": "bwk-1",
            }
        },
        "documentKekTargets": {
            "linkSetManifestHash": kek_link_mh,
            "documentKeyTargetHash": "th-1",
            "targets": [{
                "containerId": "ctr-1",
                "containerManifestHash": "mh-head",
                "containerKeyEpochId": "cke-1",
                "containerKeyEpoch": 2,
            }]
        }
    })
}

#[test]
fn staleness_short_circuits_on_link_set_change_and_checks_heads_when_matched() {
    // Link-set change short-circuits before checking heads or bundle targets.
    let changed = json!({
        "documentManifest": { "manifestHash": "mh-new" },
        "contentKeyBundle": { "linkSetManifestHash": "mh-old" },
    });
    assert!(matches!(
        parse_bundle_staleness_input(&changed).unwrap(),
        ParsedBundleStaleness::LinkSetChanged
    ));
    assert!(is_content_key_bundle_stale(&changed).unwrap());

    let current = minimal_projection("mh-1", "mh-1", "mh-head", "mh-1");
    assert!(!is_content_key_bundle_stale(&current).unwrap());

    let outdated_head = minimal_projection("mh-1", "mh-1", "mh-old-head", "mh-1");
    assert!(is_content_key_bundle_stale(&outdated_head).unwrap());
}

#[test]
fn refreshed_frontier_refuses_mismatched_link_set_manifest_hash() {
    let ok_proj = minimal_projection("mh-1", "mh-1", "mh-head", "mh-1");
    let parsed = parse_refreshed_frontier_input(&ok_proj).unwrap();
    assert_eq!(parsed.link_set_manifest_hash.as_str(), "mh-1");
    assert_eq!(parsed.verified_targets.len(), 1);
    assert_eq!(parsed.verified_targets[0].id, "ctr-1");

    let forged = minimal_projection("mh-1", "mh-1", "mh-head", "mh-forged");
    assert!(matches!(
        parse_refreshed_frontier_input(&forged),
        Err(SyncError::Crypto(_))
    ));
}

#[test]
fn inline_dek_and_active_bundle_parsers_extract_typed_fields_and_reject_zero_epoch() {
    let proj = minimal_projection("mh-1", "mh-1", "mh-head", "mh-1");
    let stale = parse_stale_content_key_bundle(&proj["contentKeyBundle"]).unwrap();
    assert_eq!(stale.targets.len(), 1);
    assert_eq!(stale.targets[0].container_id, "ctr-1");
    assert!(stale.sealed_keyring_wire.is_some());
    assert!(stale.inline_history.has_sealed_keyring);
    assert_eq!(stale.inline_history.keyring_iv, Some("iv-1"));
    assert_eq!(stale.inline_history.keyring_sealed, Some("sealed-1"));
    assert_eq!(
        stale.inline_history.predecessor_bridge.map(|b| (
            b.predecessor_commitment,
            b.iv,
            b.wrapped_key
        )),
        Some(("comm-2", "biv-1", "bwk-1"))
    );

    let partial_json = json!({ "sealedKeyring": { "iv": "" } });
    let partial = parse_inline_dek_history(&partial_json);
    assert!(partial.has_sealed_keyring);
    assert_eq!(partial.keyring_iv, None);
    assert_eq!(partial.keyring_sealed, None);
    assert!(partial.predecessor_bridge.is_none());

    let active = parse_active_bundle(&proj).unwrap();
    assert_eq!(active.epoch, 3);
    assert_eq!(active.commitment, "comm-3");
    assert_eq!(active.targets.len(), 1);

    let mut bad_epoch = proj;
    bad_epoch["contentKeyBundle"]["contentKeyEpoch"] = json!(0);
    assert!(matches!(
        parse_active_bundle(&bad_epoch),
        Err(SyncError::Protocol(_))
    ));
}
