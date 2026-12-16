//! Shared durable `document.placement` local-intent writer reused by
//! [`super::document_relink`] and post-adoption create-retry move queueing.

use tearleads_client::ports::StoragePort;
use tearleads_client::repos::RepoError;
use tearleads_client::repos::document_runtime::{IntentLinkOperation, replace_intent_link_targets};
use tearleads_client::repos::intents::{
    LocalIntentHold, LocalIntentLane, LocalIntentRecord, LocalIntentSyncStatus, upsert_local_intent,
};

pub(crate) struct DocumentPlacementIntentWrite<'a> {
    pub intent_id: &'a str,
    pub old_intent_id: &'a str,
    pub intent_type: &'a str,
    pub server_doc_id: &'a str,
    pub local_id: &'a str,
    pub target_container_id: &'a str,
    pub source_container_id: Option<String>,
    pub replace_linked_containers: bool,
    pub blocked_by_local_target: bool,
    pub created_at: String,
    pub now_iso: &'a str,
    pub targets: &'a [(IntentLinkOperation, String)],
}

pub(crate) fn write_document_placement_intent<S: StoragePort + ?Sized>(
    tx: &mut S,
    write: DocumentPlacementIntentWrite<'_>,
) -> Result<(), RepoError> {
    let intent = LocalIntentRecord {
        id: write.intent_id.to_owned(),
        lane: LocalIntentLane::DocumentPlacement,
        intent_type: write.intent_type.to_owned(),
        subject_id: write.server_doc_id.to_owned(),
        local_id: Some(write.local_id.to_owned()),
        target_container_id: write.target_container_id.to_owned(),
        source_container_id: write.source_container_id,
        replace_linked_containers: write.replace_linked_containers,
        remote_container_id: None,
        remote_metadata_document_id: None,
        remote_metadata_access_state_hash: None,
        sync_status: if write.blocked_by_local_target {
            LocalIntentSyncStatus::Blocked
        } else {
            LocalIntentSyncStatus::Pending
        },
        hold: LocalIntentHold::None,
        failure_code: None,
        last_error: None,
        last_attempted_at: None,
        created_at: write.created_at,
        updated_at: write.now_iso.to_owned(),
    };
    upsert_local_intent(tx, &intent)?;
    replace_intent_link_targets(tx, write.old_intent_id, write.intent_id, write.targets)
}
