//! The log entries that the server must prove for a request.

#![allow(clippy::unwrap_used, clippy::expect_used)]

use serde_json::{Value, json};
use tearleads_core::transparency::TransparencyLeafKind;
use tearleads_engine::transparency::TransparencyRouteKind;

use super::harvest::compute_dek_bundle_hash;
use super::select::collect_route_leaf_indices;
use super::tests_threat_matrix::settled_folder_world;
use crate::error::SimError;

/// A key bundle that the client sent is proven even if the answer leaves it out.
#[test]
fn the_key_bundle_of_a_request_is_proven_without_the_answer_naming_it() -> Result<(), SimError> {
    let (world, _) = settled_folder_world(0x5E1E_0001, "Folder")?;
    let srv = world.server()?;
    let log = &srv.transparency.as_ref().unwrap().log;
    let signed_bundle = srv
        .projections
        .documents
        .values()
        .find_map(|p| p.projection.pointer("/contentKeyBundle/signedBundle"))
        .expect("the folder has a document with a key");
    let entry = log
        .lookup_commitment(
            TransparencyLeafKind::DocumentContentKeyBundle,
            &compute_dek_bundle_hash(signed_bundle).unwrap(),
        )
        .expect("its key is in the log");

    let bundle = json!({ "contentKeyBundle": { "signedBundle": signed_bundle } });
    for (route, request) in [
        (
            TransparencyRouteKind::ContainerCreateWithMetadata,
            json!({ "metadataDocument": bundle }),
        ),
        (TransparencyRouteKind::DocumentCreate, bundle.clone()),
        (
            TransparencyRouteKind::DocumentLinkSetMutation,
            bundle.clone(),
        ),
        (TransparencyRouteKind::DocumentSync, bundle.clone()),
        (
            TransparencyRouteKind::BlobAttachmentBind,
            json!({ "documentSync": bundle }),
        ),
    ] {
        let proven =
            |request: &Value| collect_route_leaf_indices(log, route, Some(request), &json!({}));
        assert_eq!(proven(&request), [entry], "{route:?}");
        assert!(proven(&json!({})).is_empty(), "{route:?}");
    }
    Ok(())
}
