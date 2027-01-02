#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

//! Which leaves a response has to prove.

use serde_json::{Value, json};
use tearleads_core::transparency::{
    TransparencyLeaf, TransparencyProofEnvelope, VerifiedEnvelopeLeafIndex,
};

use super::transparency_wire_routes_tests::{h, make_signed_dek_bundle};
use super::{TransparencyRouteKind, extract_transparency_obligation};
use crate::sync::SyncError;

fn required_leaves(
    route: TransparencyRouteKind,
    request: Option<&Value>,
    response: &Value,
) -> Result<Vec<TransparencyLeaf>, SyncError> {
    let index = no_leaves();
    extract_transparency_obligation(route, "/", request, response, Some(&index))
        .map(|obligation| obligation.required_leaves)
}

fn no_leaves() -> VerifiedEnvelopeLeafIndex {
    let envelope = TransparencyProofEnvelope { logs: Vec::new() };
    envelope.verify_canonical_leaves().unwrap()
}

#[test]
fn the_content_key_bundle_of_a_document_has_to_be_proven() {
    let (signed, bundle_hash) = make_signed_dek_bundle("doc-1", "org-1", 1, &h("links"), &h("key"));
    let document = json!({ "contentKeyBundle": { "signedBundle": signed } });
    let bind_request = json!({
        "event": { "organizationId": "org-1" },
        "documentSync": document,
    });
    let bind_response = json!({
        "documentId": "doc-1", "slotId": "slot-1", "blobId": "blob-1", "bindingId": "bind-1",
        "eventHash": h("bind"), "documentManifestHash": h("links"),
    });
    for (route, request, response) in [
        (
            TransparencyRouteKind::ContainerWriterProjectionsQuery,
            None,
            json!({ "results": [{ "metadataDocument": document }] }),
        ),
        (
            TransparencyRouteKind::DocumentWriterProjectionsQuery,
            None,
            json!({ "results": [{ "projection": document }] }),
        ),
        (
            TransparencyRouteKind::BlobAttachmentBind,
            Some(&bind_request),
            bind_response,
        ),
    ] {
        let leaves = required_leaves(route, request, &response).unwrap();
        assert!(
            leaves.iter().any(|leaf| matches!(
                leaf,
                TransparencyLeaf::DocumentContentKeyBundle(bundle) if bundle.bundle_hash == bundle_hash
            )),
            "{route:?}"
        );
    }
}

#[test]
fn a_changed_container_follows_the_manifest_that_its_request_names() {
    let route = TransparencyRouteKind::ContainerMutation;
    let response = json!({
        "containerId": "ctr-1", "organizationId": "org-1",
        "manifestHead": { "epoch": 2, "manifestHash": h("second") },
    });
    let request = json!({ "event": { "previousManifestHash": h("first") } });
    let leaves = required_leaves(route, Some(&request), &response).unwrap();
    let [TransparencyLeaf::AccessManifestHead(head)] = leaves.as_slice() else {
        panic!("one manifest: {leaves:?}");
    };
    assert_eq!(head.prev_hash, Some(h("first")));

    let unnamed = required_leaves(route, None, &response);
    assert!(matches!(
        unnamed,
        Err(SyncError::TransparencyProofRefused(_))
    ));
}
