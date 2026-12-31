//! Unit tests for `served_org_parse` wire projection identity and root-founder
//! lineage parsing refusals.
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use serde_json::json;
use tearleads_client::repos::principal_policy::PrincipalPolicyBundle;

use super::{
    ServedProjectionRef, extract_projection_root_candidates, parse_served_projection_identities,
    parse_stored_org_founder, trace_projection_root_creators,
};
use crate::sync::SyncError;

#[test]
fn parse_served_projection_identities_rejects_missing_state_or_ids() {
    let valid_ctr = json!({
        "path": [{
            "manifestHash": "h-1",
            "state": {
                "containerId": "ctr-1",
                "organizationId": "org-1",
                "parentContainerId": null,
                "metadataDocumentId": "meta-1",
                "systemSlot": null
            }
        }]
    });
    let parsed =
        parse_served_projection_identities(ServedProjectionRef::from_wire(&valid_ctr)).unwrap();
    assert!(parsed.document.is_none());
    assert_eq!(parsed.paths.len(), 1);
    assert_eq!(parsed.paths[0][0].container_id, "ctr-1");
    assert_eq!(parsed.paths[0][0].organization_id, "org-1");
    assert_eq!(parsed.paths[0][0].manifest_hash, Some("h-1"));

    for bad in [
        json!({ "path": [{}] }),
        json!({ "path": [{ "state": { "organizationId": "org-1" } }] }),
        json!({ "path": [{ "state": { "containerId": "ctr-1" } }] }),
        json!({ "documentManifest": { "state": { "organizationId": "org-1" } } }),
    ] {
        assert!(matches!(
            parse_served_projection_identities(ServedProjectionRef::from_wire(&bad)),
            Err(SyncError::Protocol(_))
        ));
    }
}

#[test]
fn trace_projection_root_creators_refuses_conflicting_duplicate_manifest_bytes() {
    let conflicting = json!({
        "path": [{
            "manifestHash": "h-dup",
            "state": { "containerId": "ctr-root", "organizationId": "org-1", "epoch": 1 },
            "event": { "signerUserId": "u-honest" }
        }],
        "containerKeks": [{
            "containerId": "ctr-root",
            "containerManifestHistory": [{
                "manifestHash": "h-dup",
                "state": { "containerId": "ctr-root", "organizationId": "org-1", "epoch": 1 },
                "event": { "signerUserId": "u-forged" }
            }]
        }]
    });
    let wire = ServedProjectionRef::from_wire(&conflicting);
    let candidates = extract_projection_root_candidates(wire).unwrap();
    assert_eq!(candidates.len(), 1);
    assert!(matches!(
        trace_projection_root_creators(wire, &candidates),
        Err(SyncError::Crypto(ref msg)) if msg.contains("conflicting container manifest bundle bytes")
    ));
}

#[test]
fn parse_stored_org_founder_requires_version_one_signer() {
    let make_row = |prev: &str, cur: &str| PrincipalPolicyBundle {
        principal_type: "organization".to_owned(),
        principal_id: "org-1".to_owned(),
        state_hash: "h".repeat(64),
        is_current: true,
        identity_bundle_format: 1,
        current_state_json: cur.to_owned(),
        current_payload_json: "{}".to_owned(),
        current_projection_json: "[]".to_owned(),
        current_grants_json: "[]".to_owned(),
        current_member_envelopes_json: "[]".to_owned(),
        previous_states_json: prev.to_owned(),
        updated_at: "2026-01-01T00:00:00.000Z".to_owned(),
    };
    let from_prev = make_row(
        r#"[{"state":{"version":1,"signerUserId":"u-founder"}}]"#,
        r#"{"version":2,"signerUserId":"u-other"}"#,
    );
    assert_eq!(
        parse_stored_org_founder(&from_prev).as_deref(),
        Some("u-founder")
    );

    let from_cur = make_row("[]", r#"{"version":1,"signerUserId":"u-solo"}"#);
    assert_eq!(
        parse_stored_org_founder(&from_cur).as_deref(),
        Some("u-solo")
    );

    let not_v1 = make_row("[]", r#"{"version":2,"signerUserId":"u-other"}"#);
    assert_eq!(parse_stored_org_founder(&not_v1), None);
}
