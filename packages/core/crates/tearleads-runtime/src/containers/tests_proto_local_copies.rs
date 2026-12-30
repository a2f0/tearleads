//! A folder that this device made for a role goes along with `EnsureSystemContainer`.

use tearleads_client::repos::containers::get_container;
use tearleads_client::repos::documents::get_document_projection;
use tearleads_engine::sync::coordinator_lanes::SyncLaneKind;
use tearleads_proto::engine::v1::{
    EnsureSystemContainerRequest, EnsureSystemContainerResponse, SaveDocumentRequest,
    SaveDocumentResponse, UpsertContainerRequest, UpsertContainerResponse,
};
use tearleads_proto::v1::ErrorCode;

use super::{TestRes, boot_root, ctr_rpc};
use crate::host_bridge::{EngineHostCallbacks as _, HostStoragePort};
use crate::sync::tests_owed_reads::seed_read_name;
use crate::sync::tests_wave8b_runtime::init_authed_sync;
use crate::tests_proto_dispatch::ProtoHarness;

const NOW: &str = "2026-12-25T00:00:00.000Z";
const EARLIER: &str = "sys_v1_contacts";
const CURRENT: &str = "sys_v2_contacts";

fn request(slot: &str, copy: Option<&str>) -> EnsureSystemContainerRequest {
    let mut req = EnsureSystemContainerRequest::default();
    req.parent_id = "root".to_owned();
    req.organization_id = "org".to_owned();
    req.system_slot = slot.to_owned();
    req.local_copy_id = copy.map(str::to_owned);
    req.name = "Contacts".to_owned();
    req.defer_remote_sync = true;
    req.promote_local_only = true;
    req.runtime_peer_seed = "seed-copy".to_owned();
    req
}

fn ensure(
    h: &mut ProtoHarness,
    slot: &str,
    copy: Option<&str>,
) -> TestRes<EnsureSystemContainerResponse> {
    h.call(&ctr_rpc("EnsureSystemContainer"), &request(slot, copy))
}

/// A device whose first start made Contacts on the earlier slot, with a note in it.
fn device_with_copy() -> TestRes<(ProtoHarness, String)> {
    let mut h = ProtoHarness::open_migrated()?;
    let _ = boot_root(&mut h, "root", "org")?;
    let copy = ensure(&mut h, EARLIER, None)?
        .container
        .ok_or("no copy")?
        .id;
    let mut note = SaveDocumentRequest::default();
    note.local_id = "note".to_owned();
    note.document_kind = Some("note".to_owned());
    note.container_id = Some(copy.clone());
    note.organization_id = Some("org".to_owned());
    note.runtime_peer_seed = "seed-copy".to_owned();
    note.text = Some("made before".to_owned());
    let _: SaveDocumentResponse = h.call(
        "tearleads.engine.v1.EngineDocumentService/SaveDocument",
        &note,
    )?;
    Ok((h, copy))
}

fn folder_of_note(h: &ProtoHarness) -> TestRes<Option<String>> {
    let mut storage = HostStoragePort::new(&h.host);
    Ok(get_document_projection(&mut storage, "note")?.and_then(|note| note.container_id))
}

/// What the engine would send or ask for now. Counts as done afterwards.
fn take_due_lanes(h: &mut ProtoHarness) -> TestRes<Vec<SyncLaneKind>> {
    let now_ms = h.host.now_ms();
    let sync = h.state.sync.as_mut().ok_or("signed out")?;
    let scheduler = sync.engine.scheduler_mut();
    let mut kinds = Vec::new();
    while let Some(lane) = scheduler.admit_next(now_ms) {
        scheduler.settle_success(&lane.key, lane.token);
        kinds.push(lane.kind);
    }
    Ok(kinds)
}

#[test]
fn a_copy_takes_the_slot_and_only_the_folders_are_told() -> TestRes {
    let (mut h, copy) = device_with_copy()?;
    let folders = h.slice_rev("explorer")?;
    let contacts = h.slice_rev("contacts")?;
    let taken = ensure(&mut h, CURRENT, Some(&copy))?;
    assert!(taken.promoted && !taken.created && !taken.documents_moved);
    let folder = taken.container.ok_or("no folder")?;
    assert_eq!(
        (folder.id, folder.system_slot),
        (copy.clone(), Some(CURRENT.to_owned()))
    );
    assert_eq!(folder_of_note(&h)?, Some(copy));
    assert!(h.slice_rev("explorer")? > folders);
    assert_eq!(h.slice_rev("contacts")?, contacts);
    Ok(())
}

#[test]
fn a_fold_is_told_to_every_view_that_shows_its_documents() -> TestRes {
    let (mut h, copy) = device_with_copy()?;
    let _: UpsertContainerResponse = h.call(
        &ctr_rpc("UpsertContainer"),
        &UpsertContainerRequest {
            id: "account".to_owned(),
            organization_id: "org".to_owned(),
            parent_id: Some("root".to_owned()),
            metadata_document_id: Some("meta-account".to_owned()),
            display_name: Some("Contacts".to_owned()),
            system_slot: Some(CURRENT.to_owned()),
            effective_access_level: Some("admin".to_owned()),
            server_created_at: Some(NOW.to_owned()),
            server_updated_at: Some(NOW.to_owned()),
            ..UpsertContainerRequest::default()
        },
    )?;
    let waits = ensure(&mut h, CURRENT, Some(&copy))?;
    assert!(!waits.documents_moved, "its role is not proven yet");
    assert_eq!(folder_of_note(&h)?, Some(copy.clone()));

    seed_read_name(&h.host, "account", "meta-account");
    init_authed_sync(&h.host, &mut h.state);
    let _ = take_due_lanes(&mut h)?;
    // The start of a sync tells every view, so this comes after it.
    let views = ["explorer", "contacts", "document-session", "favorites"];
    let mut before = Vec::new();
    for view in views {
        before.push(h.slice_rev(view)?);
    }
    let folded = ensure(&mut h, CURRENT, Some(&copy))?;
    assert!(folded.documents_moved && !folded.promoted && !folded.created);
    assert_eq!(folded.container.ok_or("no folder")?.id, "account");
    assert_eq!(folder_of_note(&h)?.as_deref(), Some("account"));
    assert!(get_container(&mut HostStoragePort::new(&h.host), &copy)?.is_none());
    for (view, revision) in views.into_iter().zip(before) {
        assert!(h.slice_rev(view)? > revision, "{view}");
    }

    assert_eq!(take_due_lanes(&mut h)?, [SyncLaneKind::LocalIntents]);

    let explorer = h.slice_rev("explorer")?;
    assert!(!ensure(&mut h, CURRENT, Some(&copy))?.documents_moved);
    assert_eq!(
        h.slice_rev("explorer")?,
        explorer,
        "nothing is left to move"
    );
    assert_eq!(take_due_lanes(&mut h)?, []);
    Ok(())
}

#[test]
fn an_empty_name_of_a_copy_is_refused() -> TestRes {
    let (mut h, _) = device_with_copy()?;
    h.expect_err(
        &ctr_rpc("EnsureSystemContainer"),
        &request(CURRENT, Some("")),
        ErrorCode::InvalidArgument,
    )
}
