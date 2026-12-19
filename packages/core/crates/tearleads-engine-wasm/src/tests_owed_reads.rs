//! Which reads that a listing still owes a new launch asks for again.

#![allow(clippy::unwrap_used)]

use tearleads_client::repos::container_reconcile::{
    ContainerMetadataRevalidation, find_container_metadata_revalidation,
    request_container_metadata_revalidation,
};
use tearleads_client::repos::document_discovery::{
    DocumentListingRevalidation, find_document_listing_revalidation,
    request_document_listing_revalidations,
};
use tearleads_client::repos::documents::{DocumentSyncFailure, get_document, upsert_document};
use tearleads_engine::editing::CONTAINER_METADATA_APP_KIND;

use crate::host_bridge::HostStoragePort;
use crate::session_state::WasmEngineState;
use crate::test_host::NativeCallbackHost;
use crate::tests_wave8b_runtime::{init_authed_sync, seed_container, seed_doc_row};

const NOW: &str = "2026-12-19T00:00:00.000Z";

/// Stores a note and a folder that were read before, both listed as changed
/// since. Their last sync `failed` or not.
fn seed_owed(host: &NativeCallbackHost, name: &str, failed: bool) {
    let (note, folder) = (format!("note-{name}"), format!("folder-{name}"));
    let (note_doc, folder_doc) = (format!("doc-{name}"), format!("meta-folder-{name}"));
    seed_container(host, &folder, None);
    seed_doc_row(host, &note, &note_doc, "vv");
    let mut storage = HostStoragePort::new(host);
    let mut record = get_document(&mut storage, "documents", &note)
        .unwrap()
        .unwrap();
    if failed {
        record.sync_failure = DocumentSyncFailure::Failed {
            code: None,
            message: "refused".to_owned(),
            attempted_at: NOW.to_owned(),
        };
    }
    let _ = upsert_document(&mut storage, &record).unwrap();
    CONTAINER_METADATA_APP_KIND.clone_into(&mut record.app_kind);
    record.local_id = folder;
    record.document_id = Some(folder_doc.clone());
    let _ = upsert_document(&mut storage, &record).unwrap();
    let owed_note = DocumentListingRevalidation {
        local_id: note,
        document_id: note_doc,
        advertised_update_count: 2,
        advertised_access_epoch: 1,
        revision: "rev-1".to_owned(),
        requested_at: NOW.to_owned(),
    };
    request_document_listing_revalidations(&mut storage, &[owed_note]).unwrap();
    let owed_name = ContainerMetadataRevalidation {
        document_id: folder_doc,
        advertised_update_count: 2,
        revision: "rev-1".to_owned(),
        requested_at: NOW.to_owned(),
    };
    request_container_metadata_revalidation(&mut storage, &owed_name).unwrap();
}

#[test]
fn a_launch_leaves_an_owed_read_alone_after_a_failed_sync() {
    let host = NativeCallbackHost::open_memory().unwrap();
    let mut state = WasmEngineState::new();
    init_authed_sync(&host, &mut state);
    seed_owed(&host, "healthy", false);
    seed_owed(&host, "failed", true);

    let runtime = state.sync.as_mut().unwrap();
    runtime.enqueue_durable_discovery_syncs(&mut HostStoragePort::new(&host));
    let queued = format!("{:?}", runtime.engine.scheduler());
    for (id, is_asked) in [
        ("doc-healthy", true),
        ("meta-folder-healthy", true),
        ("doc-failed", false),
        ("meta-folder-failed", false),
    ] {
        let asked = queued.contains(&format!("document_id: \"{id}\""));
        assert_eq!(asked, is_asked, "{id} in {queued}");
    }

    let mut storage = HostStoragePort::new(&host);
    let note = find_document_listing_revalidation(&mut storage, "note-failed", "doc-failed");
    assert!(note.unwrap().is_some(), "the note's read is still owed");
    let name = find_container_metadata_revalidation(&mut storage, "meta-folder-failed");
    assert!(name.unwrap().is_some(), "the name's read is still owed");
}
