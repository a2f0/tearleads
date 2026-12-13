use serde_json::json;
use tearleads_client::repos::containers::ContainerRecord;

use super::verify_adoptable_self_authored_create;

fn sample_container() -> ContainerRecord {
    ContainerRecord {
        id: "ctr-child".to_owned(),
        organization_id: "org-1".to_owned(),
        parent_id: Some("ctr-root".to_owned()),
        system_slot: Some("contacts".to_owned()),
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

#[test]
fn adopts_only_self_authored_epoch1_matching_parent_with_metadata_hash() {
    let ctr = sample_container();
    let real_meta_hash = "b".repeat(64);
    let valid = sample_projection(
        Some("ctr-root"),
        "alice",
        1,
        Some(&real_meta_hash),
        Some("2026-04-07T00:00:09.000Z"),
    );
    let (meta_id, meta_hash, server_ts) =
        verify_adoptable_self_authored_create(&valid, &ctr, "ctr-root", "alice")
            .expect("self-authored matching create with real metadata manifestHash must adopt");
    assert_eq!(meta_id, "meta-child");
    assert_eq!(meta_hash, real_meta_hash);
    // Must use server createdAt and NEVER client-signed event.signedAt ("1999-01-01...").
    assert_eq!(server_ts, "2026-04-07T00:00:09.000Z");

    // When server createdAt is absent, returns empty string (caller uses local clock now_iso, never event.signedAt).
    let no_server_ts = sample_projection(Some("ctr-root"), "alice", 1, Some(&real_meta_hash), None);
    let (_, _, ts_empty) =
        verify_adoptable_self_authored_create(&no_server_ts, &ctr, "ctr-root", "alice")
            .expect("missing server createdAt delegates to now_iso");
    assert_eq!(ts_empty, "");

    // SECURITY: missing or empty metadataDocument.documentManifest.manifestHash MUST refuse adoption
    // (never silently substituting the container leaf manifestHash or "").
    let missing_meta_hash = sample_projection(Some("ctr-root"), "alice", 1, None, None);
    assert!(
        verify_adoptable_self_authored_create(&missing_meta_hash, &ctr, "ctr-root", "alice")
            .is_err()
    );
    let empty_meta_hash = sample_projection(Some("ctr-root"), "alice", 1, Some(""), None);
    assert!(
        verify_adoptable_self_authored_create(&empty_meta_hash, &ctr, "ctr-root", "alice").is_err()
    );

    // SECURITY (#3950): foreign signer, root container, or mutated epoch != 1 must refuse adoption.
    let foreign = sample_projection(Some("ctr-root"), "mallory", 1, Some(&real_meta_hash), None);
    assert!(verify_adoptable_self_authored_create(&foreign, &ctr, "ctr-root", "alice").is_err());
    let root_c = sample_projection(None, "alice", 1, Some(&real_meta_hash), None);
    assert!(verify_adoptable_self_authored_create(&root_c, &ctr, "ctr-root", "alice").is_err());
    let ep2 = sample_projection(Some("ctr-root"), "alice", 2, Some(&real_meta_hash), None);
    assert!(verify_adoptable_self_authored_create(&ep2, &ctr, "ctr-root", "alice").is_err());
}
