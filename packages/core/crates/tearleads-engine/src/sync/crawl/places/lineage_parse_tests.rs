#![allow(clippy::unwrap_used)]

use serde_json::json;
use tearleads_core::canonical::StringMap;

use super::lineage_parse::{
    parse_container_lineage_bundle, parse_container_projection_lineage, parse_lineage_bundle_map,
    parse_lineage_bundle_ref_map,
};

#[test]
fn parses_projection_lineage_and_bundle_maps() {
    let ctr_proj = json!({
        "path": [{
            "manifestHash": "mh-1",
            "state": {
                "containerId": "ctr-1",
                "organizationId": "org-1",
                "parentContainerId": null,
                "metadataDocumentId": "meta-2",
                "systemSlot": null,
                "epoch": 1
            },
            "event": { "event": { "eventType": "container.create", "signerUserId": "alice" } }
        }],
        "containerKeks": [{
            "containerManifestHistory": [{
                "manifestHash": "mh-0",
                "state": { "containerId": "ctr-1", "epoch": 1 },
                "event": { "eventType": "container.create", "signerUserId": "alice" }
            }]
        }]
    });

    let lineage = parse_container_projection_lineage(&ctr_proj);
    let path = lineage.path.as_deref().unwrap();
    assert_eq!(path.len(), 1);
    assert_eq!(path[0].signer_user_id, Some("alice"));
    assert!(lineage.bundles_by_hash.contains_key("mh-1"));
    assert!(lineage.bundles_by_hash.contains_key("mh-0"));

    let mut raw_map = StringMap::new();
    let _ = raw_map.insert("mh-1".to_owned(), ctr_proj["path"][0].clone());
    let parsed_map = parse_lineage_bundle_map(&raw_map);
    let direct = parse_container_lineage_bundle(&ctr_proj["path"][0]);
    assert_eq!(
        direct.manifest_hash,
        parsed_map.get("mh-1").and_then(|b| b.manifest_hash)
    );

    let mut ref_map = StringMap::new();
    let _ = ref_map.insert("mh-1".to_owned(), &ctr_proj["path"][0]);
    assert_eq!(
        parse_lineage_bundle_ref_map(&ref_map)
            .get("mh-1")
            .and_then(|b| b.event_type),
        Some("container.create")
    );
}
