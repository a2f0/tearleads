use serde_json::json;
use tearleads_client::repos::containers::ContainerRecord;

use super::verify_adoptable_self_authored_create;

fn sample_container(system_slot: Option<&str>) -> ContainerRecord {
    ContainerRecord {
        id: "ctr-child".to_owned(),
        organization_id: "org-1".to_owned(),
        parent_id: Some("ctr-root".to_owned()),
        system_slot: system_slot.map(str::to_owned),
        metadata_document_id: None,
        display_name: Some("Contacts".to_owned()),
        icon: None,
        effective_access_level: "admin".to_owned(),
        root_lane_member: false,
        server_created_at: None,
        server_updated_at: None,
        local_created_at: "2026-04-07T00:00:00.000Z".to_owned(),
        local_updated_at: "2026-04-07T00:00:00.000Z".to_owned(),
    }
}

fn sample_projection(
    parent: Option<&str>,
    signer: &str,
    epoch: u64,
    meta_hash: Option<&str>,
    server_created_at: Option<&str>,
) -> serde_json::Value {
    let mut obj = json!({
        "containerId": "ctr-child",
        "metadataDocumentId": "meta-child",
        "metadataDocument": {
            "documentId": "meta-child",
            "documentManifest": {
                "manifestHash": meta_hash,
            }
        },
        "path": [{
            "manifestHash": "a".repeat(64),
            "state": {
                "containerId": "ctr-child",
                "organizationId": "org-1",
                "parentContainerId": parent,
                "systemSlot": "contacts",
                "metadataDocumentId": "meta-child",
                "epoch": epoch,
            },
            "event": {
                "event": {
                    "eventType": "container.create",
                    "signerUserId": signer,
                    "signedAt": "1999-01-01T00:00:00.000Z",
                }
            }
        }]
    });
    if let Some(ts) = server_created_at {
        obj["createdAt"] = json!(ts);
    }
    obj
}

fn moved_folder_projection(
    birth_parent: &str,
    head_parent: &str,
    birth_signer: &str,
    move_signer: &str,
    birth_org: &str,
    meta_hash: &str,
) -> serde_json::Value {
    let ep1_hash = "1".repeat(64);
    let ep2_hash = "2".repeat(64);
    let ep1 = json!({
        "manifestHash": ep1_hash,
        "state": {
            "containerId": "ctr-child",
            "organizationId": birth_org,
            "parentContainerId": birth_parent,
            "systemSlot": null,
            "metadataDocumentId": "meta-child",
            "epoch": 1,
        },
        "event": {
            "event": {
                "eventType": "container.create",
                "signerUserId": birth_signer,
            }
        }
    });
    let ep2 = json!({
        "manifestHash": ep2_hash,
        "state": {
            "containerId": "ctr-child",
            "organizationId": "org-1",
            "parentContainerId": head_parent,
            "previousManifestHash": ep1_hash,
            "systemSlot": null,
            "metadataDocumentId": "meta-child",
            "epoch": 2,
        },
        "event": {
            "event": {
                "eventType": "container.move",
                "signerUserId": move_signer,
            }
        }
    });
    json!({
        "containerId": "ctr-child",
        "createdAt": "2026-04-07T00:00:09.000Z",
        "metadataDocumentId": "meta-child",
        "metadataDocument": {
            "documentId": "meta-child",
            "documentManifest": {
                "manifestHash": meta_hash,
            }
        },
        "path": [ep2],
        "containerKeks": [{
            "containerId": "ctr-child",
            "containerManifestHistory": [ep1],
        }]
    })
}

#[test]
fn adopts_only_self_authored_epoch1_matching_parent_with_metadata_hash() {
    let ctr = sample_container(Some("contacts"));
    let real_meta_hash = "b".repeat(64);
    let valid = sample_projection(
        Some("ctr-root"),
        "alice",
        1,
        Some(&real_meta_hash),
        Some("2026-04-07T00:00:09.000Z"),
    );
    let verified =
        verify_adoptable_self_authored_create(&valid, &ctr, "org-1", "ctr-root", "alice")
            .expect("self-authored matching create with real metadata manifestHash must adopt");
    assert_eq!(verified.metadata_document_id, "meta-child");
    assert_eq!(verified.metadata_manifest_hash, real_meta_hash);
    assert_eq!(verified.birth_parent_id, "ctr-root");
    assert_eq!(verified.head_parent_id, "ctr-root");
    // Must use server createdAt and NEVER client-signed event.signedAt ("1999-01-01...").
    assert_eq!(verified.server_created_at, "2026-04-07T00:00:09.000Z");

    // When server createdAt is absent, returns empty string (caller uses local clock now_iso, never event.signedAt).
    let no_server_ts = sample_projection(Some("ctr-root"), "alice", 1, Some(&real_meta_hash), None);
    let verified_no_ts =
        verify_adoptable_self_authored_create(&no_server_ts, &ctr, "org-1", "ctr-root", "alice")
            .expect("missing server createdAt delegates to now_iso");
    assert_eq!(verified_no_ts.server_created_at, "");

    // SECURITY: missing or empty metadataDocument.documentManifest.manifestHash MUST refuse adoption
    // (never silently substituting the container leaf manifestHash or "").
    let missing_meta_hash = sample_projection(Some("ctr-root"), "alice", 1, None, None);
    assert!(
        verify_adoptable_self_authored_create(
            &missing_meta_hash,
            &ctr,
            "org-1",
            "ctr-root",
            "alice"
        )
        .is_err()
    );
    let empty_meta_hash = sample_projection(Some("ctr-root"), "alice", 1, Some(""), None);
    assert!(
        verify_adoptable_self_authored_create(&empty_meta_hash, &ctr, "org-1", "ctr-root", "alice")
            .is_err()
    );

    // SECURITY (#3950): foreign signer, root container, wrong systemSlot parent,
    // or epoch >= 2 without verified epoch-1 lineage must refuse adoption.
    let foreign = sample_projection(Some("ctr-root"), "mallory", 1, Some(&real_meta_hash), None);
    assert!(
        verify_adoptable_self_authored_create(&foreign, &ctr, "org-1", "ctr-root", "alice")
            .is_err()
    );
    let wrong_slot_parent =
        sample_projection(Some("ctr-other"), "alice", 1, Some(&real_meta_hash), None);
    assert!(
        verify_adoptable_self_authored_create(
            &wrong_slot_parent,
            &ctr,
            "org-1",
            "ctr-root",
            "alice"
        )
        .is_err()
    );
    let root_c = sample_projection(None, "alice", 1, Some(&real_meta_hash), None);
    assert!(
        verify_adoptable_self_authored_create(&root_c, &ctr, "org-1", "ctr-root", "alice").is_err()
    );
    let ep2 = sample_projection(Some("ctr-root"), "alice", 2, Some(&real_meta_hash), None);
    assert!(
        verify_adoptable_self_authored_create(&ep2, &ctr, "org-1", "ctr-root", "alice").is_err()
    );
}

#[test]
fn adopts_moved_folder_through_verified_epoch1_birth_lineage_and_refuses_foreign_birth() {
    let folder = sample_container(None);
    let real_meta_hash = "c".repeat(64);

    // Peer moved Alice's folder from ctr-drafts -> ctr-archive (epoch 2).
    let moved_by_peer = moved_folder_projection(
        "ctr-drafts",
        "ctr-archive",
        "alice",
        "bob",
        "org-1",
        &real_meta_hash,
    );
    let verified = verify_adoptable_self_authored_create(
        &moved_by_peer,
        &folder,
        "org-1",
        "ctr-drafts",
        "alice",
    )
    .expect("peer-moved self-authored folder with full epoch-1 lineage must adopt");
    assert_eq!(verified.birth_parent_id, "ctr-drafts");
    assert_eq!(verified.head_parent_id, "ctr-archive");
    assert_eq!(verified.metadata_document_id, "meta-child");
    assert_eq!(verified.metadata_manifest_hash, real_meta_hash);

    // Local user also moved the ordinary folder before hydration (expected_parent = ctr-work).
    let verified_local_move = verify_adoptable_self_authored_create(
        &moved_by_peer,
        &folder,
        "org-1",
        "ctr-work",
        "alice",
    )
    .expect("local pre-hydration move on self-authored ordinary folder must adopt");
    assert_eq!(verified_local_move.birth_parent_id, "ctr-drafts");
    assert_eq!(verified_local_move.head_parent_id, "ctr-archive");

    // SECURITY: epoch-2 folder moved by Alice whose epoch-1 birth was signed by Mallory MUST fail.
    let foreign_birth = moved_folder_projection(
        "ctr-drafts",
        "ctr-archive",
        "mallory",
        "alice",
        "org-1",
        &real_meta_hash,
    );
    assert!(
        verify_adoptable_self_authored_create(
            &foreign_birth,
            &folder,
            "org-1",
            "ctr-drafts",
            "alice"
        )
        .is_err()
    );

    // SECURITY: epoch-1 birth in a different organization MUST fail.
    let foreign_org = moved_folder_projection(
        "ctr-drafts",
        "ctr-archive",
        "alice",
        "alice",
        "org-other",
        &real_meta_hash,
    );
    assert!(
        verify_adoptable_self_authored_create(
            &foreign_org,
            &folder,
            "org-1",
            "ctr-drafts",
            "alice"
        )
        .is_err()
    );
}
