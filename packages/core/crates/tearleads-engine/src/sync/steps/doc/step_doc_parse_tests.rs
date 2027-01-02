#![allow(clippy::unwrap_used)]

use serde_json::json;
use tearleads_core::canonical::StringMap;

use super::{
    ContentKeyBundleWire, all_linked_folders_served, decode_batch_pull_results,
    parse_stale_heal_init, placeholder_projection_fields, read_bundle_commitment,
    read_bundle_epoch_u32, signed_linked_folder_ids,
};
use crate::sync::documents::document_sync_types::MAX_DOCUMENT_PULL_BATCH_ITEMS;
use crate::sync::held_placements::VerifiedDocumentHeadRef;
use crate::sync::steps::doc::step_doc_pull_batch::PrimaryBatchOutcome;

#[test]
fn bundle_wire_and_projection_field_parsers_validate_fields() {
    let valid = json!({
        "contentKeyEpoch": 3,
        "contentKeyCommitment": "comm-3",
    });
    let wire = ContentKeyBundleWire::from_wire(&valid);
    assert_eq!(wire.epoch_u32(), Some(3));
    assert_eq!(wire.commitment(), Some("comm-3"));
    assert_eq!(
        read_bundle_epoch_u32(&json!({ "contentKeyEpoch": 0 })),
        None
    );
    assert_eq!(
        read_bundle_epoch_u32(&json!({ "contentKeyEpoch": u64::from(u32::MAX) + 1 })),
        None
    );
    assert_eq!(
        read_bundle_commitment(&json!({ "contentKeyCommitment": "" })),
        None
    );

    let proj = json!({
        "documentManifest": {
            "manifestHash": "mh-1",
            "state": {
                "organizationId": "org-1",
                "linkedContainerIds": ["ctr-1", "ctr-2"],
            }
        },
        "authorizingContainerPaths": [
            { "path": [{ "state": { "containerId": "ctr-1" } }] }
        ],
        "linkedContainerPublicPaths": [
            { "path": [{ "state": { "containerId": "ctr-2" } }] }
        ],
        "contentKeyBundle": valid,
        "documentKekTargets": {
            "linkSetManifestHash": "mh-1",
            "documentKeyTargetHash": "th-1",
        }
    });
    let head = VerifiedDocumentHeadRef::from_verified(&proj);
    assert_eq!(
        placeholder_projection_fields(head),
        (Some("ctr-1"), Some("org-1"))
    );
    assert_eq!(signed_linked_folder_ids(head), vec!["ctr-1", "ctr-2"]);
    assert!(all_linked_folders_served(head));

    let init = parse_stale_heal_init(head).unwrap();
    assert_eq!(init.organization_id, "org-1");
    assert_eq!(init.stale_epoch, 3);
    assert_eq!(init.stale_commitment, "comm-3");
    assert_eq!(init.link_set_manifest_hash, "mh-1");
    assert_eq!(init.expected_target_hash, "th-1");

    let mut incomplete = proj;
    incomplete["linkedContainerPublicPaths"] = json!([]);
    assert!(!all_linked_folders_served(
        VerifiedDocumentHeadRef::from_verified(&incomplete)
    ));
}

#[test]
fn decode_batch_pull_results_handles_stale_deferred_and_missing_results() {
    let extras = StringMap::new();
    assert!(decode_batch_pull_results(&json!({}), "doc-1", 1, &extras).is_err());

    let stale = json!({
        "results": [{
            "documentId": "doc-1",
            "failure": {
                "status": 409,
                "body": { "code": "document_sync_state_stale" },
            }
        }]
    });
    let (outcome, cached) = decode_batch_pull_results(&stale, "doc-1", 1, &extras).unwrap();
    assert!(matches!(outcome, PrimaryBatchOutcome::Stale));
    assert!(cached.is_empty());

    let deferred = json!({
        "results": [{ "documentId": "doc-other" }]
    });
    let (outcome, _) = decode_batch_pull_results(&deferred, "doc-1", 1, &extras).unwrap();
    assert!(matches!(outcome, PrimaryBatchOutcome::Deferred));
}

#[test]
fn only_pages_that_were_asked_for_are_kept_from_a_batch() {
    let page = |id: &str| {
        json!({
            "documentId": id,
            "sync": {
                "documentId": id,
                "acceptedOutgoingUpdateIds": [],
                "commitLsn": "0/1",
                "commitLsnMode": "tracked",
                "contentKeyBundles": [],
                "pullPage": {
                    "hasMore": false, "nextCursor": null,
                    "throughUpdateCount": 0, "throughUpdateId": null,
                },
                "updates": [],
            },
        })
    };
    let mut extras = StringMap::new();
    let _ = extras.insert("doc-2".to_owned(), (Some("cursor-2".to_owned()), 3));
    let _ = extras.insert("doc-3".to_owned(), (None, 1));
    let gone = json!({
        "documentId": "doc-3",
        "failure": { "status": 404, "body": { "code": "document_not_found" } },
    });
    let batch = json!({ "results": [page("doc-9"), page("doc-2"), gone, page("doc-1")] });
    let (outcome, cached) = decode_batch_pull_results(&batch, "doc-1", 1, &extras).unwrap();
    let PrimaryBatchOutcome::Sync(primary) = outcome else {
        panic!("the page of doc-1 was not read");
    };
    assert_eq!(primary.document_id, "doc-1");
    let [(id, cursor, epoch, second)] = cached.as_slice() else {
        panic!("kept {} pages instead of one", cached.len());
    };
    assert_eq!(
        (id.as_str(), cursor.as_deref(), *epoch),
        ("doc-2", Some("cursor-2"), 3)
    );
    assert_eq!(second.document_id, "doc-2");

    let too_many = json!({ "results": vec![page("doc-1"); MAX_DOCUMENT_PULL_BATCH_ITEMS + 1] });
    assert!(decode_batch_pull_results(&too_many, "doc-1", 1, &extras).is_err());
}
