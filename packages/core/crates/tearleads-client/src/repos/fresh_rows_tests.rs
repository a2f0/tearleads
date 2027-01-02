//! A row that was just made says nothing about the server.

use super::containers::ContainerRecord;
use super::documents::{DocumentRecord, DocumentSyncFailure};
use super::intents::{LocalIntentHold, LocalIntentLane, LocalIntentRecord, LocalIntentSyncStatus};

const NOW: &str = "2026-04-01T00:00:00.000Z";

#[test]
fn a_fresh_folder_is_on_this_device_only() {
    let folder = ContainerRecord::new("folder", "org-1", "write", NOW);
    assert_eq!(
        (folder.id.as_str(), folder.organization_id.as_str()),
        ("folder", "org-1")
    );
    assert_eq!(folder.effective_access_level, "write");
    assert!(!folder.root_lane_member);
    assert_eq!(folder.metadata_document_id, None);
    assert_eq!(folder.server_created_at, None);
    assert_eq!(folder.server_updated_at, None);
}

#[test]
fn a_fresh_document_was_never_synced() {
    let document = DocumentRecord::new("documents", "note", "read", NOW);
    assert_eq!(
        (document.app_kind.as_str(), document.local_id.as_str()),
        ("documents", "note")
    );
    assert_eq!(document.effective_access_level, "read");
    assert!(document.is_never_synced());
    assert_eq!(document.document_id, None);
    assert_eq!(document.access_state_hash, None);
    assert!(!document.restored_from_backup);
    assert_eq!(document.sync_failure, DocumentSyncFailure::None);
}

#[test]
fn a_fresh_intent_waits_for_its_first_attempt() {
    let lane = LocalIntentLane::DocumentPlacement;
    let intent = LocalIntentRecord::new("intent", lane, "document.link", "doc", "folder", NOW);
    assert_eq!(
        (
            intent.subject_id.as_str(),
            intent.target_container_id.as_str()
        ),
        ("doc", "folder")
    );
    assert_eq!(intent.sync_status, LocalIntentSyncStatus::Pending);
    assert_eq!(intent.hold, LocalIntentHold::None);
    assert!(!intent.replace_linked_containers);
    assert_eq!(intent.remote_container_id, None);
    assert_eq!(intent.last_attempted_at, None);
}
