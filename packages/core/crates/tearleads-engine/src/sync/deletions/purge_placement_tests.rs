#![allow(clippy::unwrap_used)]

use serde_json::{Value, json};
use tearleads_client::schema::ensure_full_database_schema;
use tearleads_core::canonical::StringSet;
use tearleads_sqlite::NativeSqliteConnection;

use crate::sync::SyncError;
use crate::sync::deletions::purge_parse::{
    parse_doc_placement_view, parse_purge_selection_continuation, parse_verified_deletion_proof,
};
use crate::sync::deletions::purge_placement::{ExpectedPurgePlacement, PlacementLinks};
use crate::sync::deletions::purge_wire::{
    CanonicalContainerHead, ParsedPurgeProof, parse_manifest_identity,
};
use crate::sync::ids::{DocumentId, OrganizationId};
use crate::test_support::seed_container;

/// A document's signed head with links to `folders`, all directly in `TRASH`.
fn head(folders: &[&str]) -> Value {
    let paths = folders.iter().map(|id| {
        json!({ "path": [
            { "state": { "containerId": TRASH, "parentContainerId": "root" } },
            { "state": { "containerId": id, "parentContainerId": TRASH } },
        ] })
    });
    json!({
        "authorizingContainerPaths": paths.collect::<Vec<_>>(),
        "contentKeyBundle": { "contentKeyCommitment": "commitment", "contentKeyEpoch": 1 },
        "documentManifest": {
            "manifestHash": "head",
            "state": { "epoch": 1, "linkedContainerIds": folders, "organizationId": "org" },
        },
    })
}

const TRASH: &str = "trash";

/// A document in a folder that was restored here and in one that still goes must
/// be taken out of the latter alone: purging it would empty the restored folder.
#[test]
fn a_folder_that_was_taken_out_keeps_a_document_that_is_also_in_the_selection() {
    let ids = ["restored", "doomed", TRASH];
    let all: StringSet = ids.iter().map(|id| (*id).to_owned()).collect();
    let parent = Some("root".to_owned());
    let selected = ExpectedPurgePlacement::resumed(TRASH.to_owned(), parent, None, all.clone());
    let view = parse_doc_placement_view(&head(&["restored", "doomed"])).unwrap();
    let links = selected.split_links(&view);
    assert_eq!(links.inside.len(), 2);
    assert_eq!(links.outside, Vec::<String>::new());

    let mut left = all;
    assert!(left.remove("restored"));
    let links = selected.narrowed_to(left).split_links(&view);
    assert_eq!(links.inside, ["doomed"]);
    assert_eq!(links.outside, ["restored"]);
}

#[test]
fn a_document_is_shown_in_a_folder_that_this_device_can_read_if_there_is_one() {
    let mut db = NativeSqliteConnection::open_memory().unwrap();
    ensure_full_database_schema(&mut db, 1_765_000_000_000).unwrap();
    let links = PlacementLinks {
        inside: Vec::new(),
        outside: vec!["hidden".to_owned(), "home".to_owned()],
    };
    let shown = |db: &mut _| links.shown_first(db).unwrap().cloned();
    assert_eq!(shown(&mut db).as_deref(), Some("hidden"));
    seed_container(&mut db, "home", "org", None, true);
    assert_eq!(shown(&mut db).as_deref(), Some("home"));
}

#[test]
fn parse_manifest_identity_extracts_typed_fields_and_rejects_missing_epoch() {
    let valid = json!({
        "manifestHash": "a".repeat(64),
        "state": { "containerId": "folder-1", "organizationId": "org-1", "epoch": 3 }
    });
    let ident = parse_manifest_identity(&valid, "containerId").unwrap();
    assert_eq!(ident.object_id, "folder-1");
    assert_eq!(ident.organization_id, OrganizationId::new("org-1"));
    assert_eq!(ident.manifest_hash.as_str(), "a".repeat(64));
    assert_eq!(ident.epoch, 3);

    let missing_epoch = json!({
        "manifestHash": "a".repeat(64),
        "state": { "containerId": "folder-1", "organizationId": "org-1" }
    });
    assert!(matches!(
        parse_manifest_identity(&missing_epoch, "containerId"),
        Err(SyncError::Protocol(_))
    ));
}

#[test]
fn canonical_container_head_rejects_forged_manifest_hash() {
    let bundle = json!({
        "manifestHash": "0".repeat(64),
        "state": {
            "containerId": "folder-1",
            "organizationId": "org-1",
            "epoch": 1,
            "kind": "folder",
            "principals": []
        }
    });
    let err = CanonicalContainerHead::from_wire_bundle(&bundle).unwrap_err();
    assert!(matches!(err, SyncError::Keying(_)), "got {err:?}");
}

#[test]
fn parse_purge_selection_continuation_validates_target_and_non_empty_ids() {
    let raw = json!({
        "rootId": "trash",
        "keepRoot": true,
        "parentId": "root",
        "trashId": null,
        "scope": ["trash", "child"],
        "documents": ["doc-1"],
        "folders": ["child"],
        "unlinkCount": 2
    })
    .to_string();
    let parsed = parse_purge_selection_continuation(&raw, "trash", true).unwrap();
    assert_eq!(parsed.parent_id.as_deref(), Some("root"));
    assert_eq!(parsed.trash_id, None);
    assert_eq!(parsed.documents, vec!["doc-1"]);
    assert_eq!(parsed.folders, vec!["child"]);
    assert_eq!(parsed.unlink_count, 2);
    assert!(parsed.scope.contains("child"));

    assert!(parse_purge_selection_continuation(&raw, "other", true).is_err());
    assert!(parse_purge_selection_continuation(&raw, "trash", false).is_err());

    let empty_doc = json!({
        "rootId": "trash",
        "keepRoot": true,
        "parentId": null,
        "trashId": null,
        "scope": ["trash"],
        "documents": [""],
        "folders": [],
        "unlinkCount": 0
    })
    .to_string();
    assert!(parse_purge_selection_continuation(&empty_doc, "trash", true).is_err());
}

#[test]
fn parse_verified_deletion_proof_reads_signer_and_rejects_bad_path_hash() {
    let ok = json!({
        "deletion": { "event": { "event": { "signerUserId": "alice" } } },
        "path": []
    });
    let parsed = parse_verified_deletion_proof(&ok).unwrap();
    assert_eq!(parsed.signer_user_id.as_deref(), Some("alice"));
    assert_eq!(parsed.path, Vec::new());

    let bad = json!({
        "deletion": { "event": { "event": { "signerUserId": "alice" } } },
        "path": [{
            "manifestHash": "f".repeat(64),
            "state": {
                "containerId": "folder-1",
                "organizationId": "org-1",
                "epoch": 1,
                "kind": "folder",
                "principals": []
            }
        }]
    });
    assert!(matches!(
        parse_verified_deletion_proof(&bad),
        Err(SyncError::Keying(_))
    ));
}

#[test]
fn parsed_purge_proof_rejects_wrong_document_org_or_hash() {
    let valid_hash = "b".repeat(64);
    let proof = json!({
        "documentId": "doc-1",
        "purgeEvent": { "event": {}, "body": {} },
        "documentManifest": {
            "manifestHash": valid_hash,
            "state": { "organizationId": "org-1", "epoch": 2 }
        },
        "reclaimedBlobStorageKeys": ["blob-a"]
    });
    let parsed = ParsedPurgeProof::parse_for_commit(
        &proof,
        DocumentId::new("doc-1"),
        OrganizationId::new("org-1"),
    )
    .unwrap();
    assert_eq!(parsed.doc_epoch, 2);
    assert_eq!(parsed.reclaimed_blob_storage_keys, vec!["blob-a"]);

    assert!(
        ParsedPurgeProof::parse_for_commit(
            &proof,
            DocumentId::new("doc-2"),
            OrganizationId::new("org-1")
        )
        .is_err()
    );
    assert!(
        ParsedPurgeProof::parse_for_commit(
            &proof,
            DocumentId::new("doc-1"),
            OrganizationId::new("org-2")
        )
        .is_err()
    );
}
