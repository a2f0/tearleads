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

fn sample_projection(parent: Option<&str>, signer: &str, epoch: u64) -> serde_json::Value {
    json!({
        "containerId": "ctr-child",
        "metadataDocumentId": "meta-child",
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
                    "signedAt": "2026-04-07T00:00:00.000Z",
                }
            }
        }]
    })
}

#[test]
fn adopts_only_self_authored_epoch1_matching_parent() {
    let ctr = sample_container();
    let valid = sample_projection(Some("ctr-root"), "alice", 1);
    let (meta_id, _, _) =
        verify_adoptable_self_authored_create(&valid, &ctr, "ctr-root", "alice")
            .expect("self-authored matching create must adopt");
    assert_eq!(meta_id, "meta-child");

    let foreign = sample_projection(Some("ctr-root"), "mallory", 1);
    assert!(verify_adoptable_self_authored_create(&foreign, &ctr, "ctr-root", "alice").is_err());
    let root_c = sample_projection(None, "alice", 1);
    assert!(verify_adoptable_self_authored_create(&root_c, &ctr, "ctr-root", "alice").is_err());
    let ep2 = sample_projection(Some("ctr-root"), "alice", 2);
    assert!(verify_adoptable_self_authored_create(&ep2, &ctr, "ctr-root", "alice").is_err());
}
