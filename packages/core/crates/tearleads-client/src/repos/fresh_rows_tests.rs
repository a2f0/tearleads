//! A row that was just made says nothing about the server. Every field is printed here, so that
//! a new one needs a decision.

use super::containers::ContainerRecord;
use super::documents::DocumentRecord;
use super::intents::{LocalIntentLane, LocalIntentRecord};

const NOW: &str = "2026-04-01";

#[test]
fn a_fresh_folder_is_on_this_device_only() {
    let folder = ContainerRecord::new("folder", "org-1", "write", NOW);
    assert_eq!(
        format!("{folder:#?}"),
        r#"ContainerRecord {
    id: "folder",
    organization_id: "org-1",
    parent_id: None,
    metadata_document_id: None,
    system_slot: None,
    display_name: None,
    icon: None,
    effective_access_level: "write",
    root_lane_member: false,
    local_created_at: "2026-04-01",
    local_updated_at: "2026-04-01",
    server_created_at: None,
    server_updated_at: None,
}"#
    );
}

#[test]
fn a_fresh_document_was_never_synced() {
    let document = DocumentRecord::new("documents", "note", "read", NOW);
    assert!(document.is_never_synced());
    assert_eq!(
        format!("{document:#?}"),
        r#"DocumentRecord {
    app_kind: "documents",
    local_id: "note",
    document_id: None,
    access_epoch: 1,
    access_state_hash: None,
    effective_access_level: "read",
    last_commit_lsn: None,
    pending_base_version: None,
    pull_continuation: None,
    peer_salt: None,
    committed_version: None,
    recovery_generation: 0,
    recovery_document_id: None,
    snapshot_end_version: "",
    restored_from_backup: false,
    sync_failure: None,
    updated_at: "2026-04-01",
}"#
    );
}

#[test]
fn a_fresh_intent_waits_for_its_first_attempt() {
    let lane = LocalIntentLane::DocumentPlacement;
    let intent = LocalIntentRecord::new("intent", lane, "document.link", "doc", "folder", NOW);
    assert_eq!(
        format!("{intent:#?}"),
        r#"LocalIntentRecord {
    id: "intent",
    lane: DocumentPlacement,
    intent_type: "document.link",
    subject_id: "doc",
    local_id: None,
    target_container_id: "folder",
    source_container_id: None,
    replace_linked_containers: false,
    remote_container_id: None,
    remote_metadata_document_id: None,
    remote_metadata_access_state_hash: None,
    sync_status: Pending,
    hold: None,
    failure_code: None,
    last_error: None,
    last_attempted_at: None,
    created_at: "2026-04-01",
    updated_at: "2026-04-01",
}"#
    );
}
