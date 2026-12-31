#![allow(clippy::unwrap_used)]

use serde_json::json;

use super::roles_parse::{
    ParsedProjectionKind, SignedNameStatus, parse_signed_container_state, parse_signed_name_status,
    parse_signed_path_naming, projection_kind, signed_metadata_document_id,
};

#[test]
fn classifies_roles_metadata_names_and_document_precedence() {
    let state = json!({
        "containerId": "ctr-1",
        "organizationId": "org-1",
        "parentContainerId": "root",
        "metadataDocumentId": "meta-1",
        "systemSlot": null,
        "directGrants": [{ "subjectType": "user", "subjectId": "alice" }]
    });
    let parsed_state = parse_signed_container_state(&state).unwrap();
    assert_eq!(parsed_state.identity.container_id, "ctr-1");
    assert_eq!(parsed_state.direct_grants.len(), 1);
    assert!(parse_signed_container_state(&json!({ "containerId": "ctr-1" })).is_none());

    let doc_proj = json!({
        "documentManifest": { "manifestHash": "dm-1" },
        "authorizingContainerPaths": [{ "path": [{ "state": state }] }]
    });
    assert_eq!(projection_kind(&doc_proj), ParsedProjectionKind::Document);
    assert_eq!(
        parse_signed_name_status(&doc_proj, "ctr-1", "meta-1"),
        SignedNameStatus::MatchesDocument
    );
    assert_eq!(
        parse_signed_name_status(&doc_proj, "ctr-1", "meta-other"),
        SignedNameStatus::Unmatched
    );
    assert!(parse_signed_path_naming(&doc_proj, "ctr-1", "meta-1").is_some());

    // Document projections take precedence over any top-level `path` field.
    let dual_proj = json!({
        "documentManifest": { "manifestHash": "dm-1" },
        "authorizingContainerPaths": [{
            "path": [{ "state": { "containerId": "ctr-1", "metadataDocumentId": "meta-1" } }]
        }],
        "path": [{ "state": { "containerId": "ctr-1", "metadataDocumentId": "meta-other" } }]
    });
    assert_eq!(
        parse_signed_name_status(&dual_proj, "ctr-1", "meta-1"),
        SignedNameStatus::MatchesDocument
    );

    let ctr_proj = json!({
        "path": [{
            "state": {
                "containerId": "ctr-1",
                "metadataDocumentId": "meta-2"
            }
        }]
    });
    assert_eq!(projection_kind(&ctr_proj), ParsedProjectionKind::Container);
    assert_eq!(signed_metadata_document_id(&ctr_proj), Some("meta-2"));
    assert_eq!(
        parse_signed_name_status(&ctr_proj, "ctr-1", "meta-1"),
        SignedNameStatus::ContainerNamesOtherDocument
    );
}
