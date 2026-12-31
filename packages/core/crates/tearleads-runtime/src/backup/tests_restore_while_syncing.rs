//! A backup is restored while the engine waits for answers about the rows from before.
#![allow(clippy::unwrap_used, clippy::indexing_slicing)]

use serde_json::{Value, json};
use tearleads_client::repos::watermarks::{ContainerSyncLane, get_container_sync_watermark};
use tearleads_engine::sync::projections_wire::HeldProjectionCitations;
use tearleads_proto::engine::v1::{
    ExportBackupRequest, ExportBackupResponse, RestoreBackupRequest, RestoreBackupResponse,
};

use crate::auth::tests_remote_auth_ops::{call_ok, deliver_json, first_http, setup_sync};
use crate::host_bridge::HostStoragePort;
use crate::org::tests_remote_org_identities::live_actor;
use crate::org::tests_remote_org_mutations::gen_keys;
use crate::sync::recovery::tests_root_membership::step_until_parent_lanes_request;
use crate::sync::tests_sync_credentials_device::run_sql;
use crate::sync::tests_wave8b_runtime::seed_doc_row;
use crate::tests_proto_dispatch::ProtoHarness;

const LISTING: &str = "/containers/parent-lanes/query";
const MEMBERSHIPS: &str = "/organization-memberships";
const ORG_ID: &str = "11111111-1111-4111-8111-111111111111";
const READ_TO: &str = "folder-1";

fn signed_in() -> ProtoHarness {
    let (host, state) = setup_sync(true);
    let mut app = ProtoHarness { host, state };
    crate::test_host::install_blob_key_proto(&app.host, &mut app.state, &[0x42_u8; 32], "restore");
    app
}

fn export(app: &mut ProtoHarness) -> Vec<u8> {
    let mut export = ExportBackupRequest::default();
    export.allow_unencrypted = true;
    let method = "tearleads.engine.v1.EngineBackupService/ExportBackup";
    let mut file: ExportBackupResponse = app.call(method, &export).unwrap();
    std::mem::take(&mut file.archive)
}

fn restore(app: &mut ProtoHarness, archive: Vec<u8>) {
    let mut restore = RestoreBackupRequest::default();
    restore.archive = archive;
    restore.allow_unencrypted = true;
    let method = "tearleads.engine.v1.EngineBackupService/RestoreBackup";
    let _: RestoreBackupResponse = app.call(method, &restore).unwrap();
}

/// Restores what the device has just exported.
fn restore_own_backup(app: &mut ProtoHarness) {
    let archive = export(app);
    restore(app, archive);
}

fn pause(app: &mut ProtoHarness, paused: bool) {
    crate::test_host::set_org_sync_pause_proto(&app.host, &mut app.state, ORG_ID, paused);
}

/// Whether sync leaves the organization alone.
fn is_blocked(app: &ProtoHarness) -> bool {
    let sync = app.state.sync.as_ref().unwrap();
    sync.engine.is_organization_sync_blocked(ORG_ID)
}

/// The server has nothing new for the user up to [`READ_TO`].
fn listed() -> Value {
    json!({ "results": [{
        "laneId": "root",
        "page": {
            "items": [],
            "tombstones": [],
            "hasMore": false,
            "nextWatermark": { "id": READ_TO, "updatedAt": "2026-04-01T00:00:01.000Z" },
        },
    }] })
}

/// The request that sync sends next: with `step`, or with the step after it.
fn next_request(app: &mut ProtoHarness, step: Value) -> (u64, String) {
    let idle = step["pendingHttpRequestId"].is_null();
    let step = if idle {
        call_ok(&app.host, &mut app.state, "syncStep", &json!({}))
    } else {
        step
    };
    let (id, _, url, _) = first_http(&step);
    (id, url)
}

/// Up to where this device has read the folders.
fn mark(app: &ProtoHarness) -> Option<String> {
    let mut storage = HostStoragePort::new(&app.host);
    let mark = get_container_sync_watermark(&mut storage, &ContainerSyncLane::Parent(None));
    mark.unwrap().map(|it| it.watermark_id)
}

/// With the mark of a listing from before, the server would never send the places that it has
/// again, and the restored ones would stay.
#[test]
fn a_listing_from_before_a_restore_leaves_no_mark() {
    let mut app = signed_in();
    let _ = crate::test_host::sync_request_crawl_proto(&app.host, &mut app.state, None, None);
    let (before, url, _) = step_until_parent_lanes_request(&app.host, &mut app.state);
    assert!(url.ends_with(LISTING), "{url}");
    restore_own_backup(&mut app);

    let step = deliver_json(&app.host, &mut app.state, before, 200, &listed());
    assert_eq!(mark(&app), None);
    let (members, url) = next_request(&mut app, step);
    assert!(url.ends_with(MEMBERSHIPS), "{url}");
    let nobody = json!({ "memberships": [], "revision": "rev-0" });
    let step = deliver_json(&app.host, &mut app.state, members, 200, &nobody);
    let (again, url) = next_request(&mut app, step);
    assert!(url.ends_with(LISTING), "{url}");
    let _ = deliver_json(&app.host, &mut app.state, again, 200, &listed());
    assert_eq!(mark(&app).as_deref(), Some(READ_TO));
}

fn held_folder_states(app: &mut ProtoHarness) -> &mut HeldProjectionCitations {
    app.state.sync.as_mut().unwrap().engine.held_citations_mut()
}

/// Nothing was on its way, and the device had read everything.
#[test]
fn the_engine_lists_everything_again_after_a_restore() {
    let mut app = signed_in();
    let _ = crate::test_host::sync_request_crawl_proto(&app.host, &mut app.state, None, None);
    let (id, ..) = step_until_parent_lanes_request(&app.host, &mut app.state);
    let _ = deliver_json(&app.host, &mut app.state, id, 200, &listed());
    assert_eq!(mark(&app).as_deref(), Some(READ_TO));
    let state_of_a_folder = json!({ "manifestHash": "a".repeat(64) });
    held_folder_states(&mut app).insert_served_bundle(state_of_a_folder);
    assert_eq!(held_folder_states(&mut app).bundles.len(), 1);
    restore_own_backup(&mut app);

    assert_eq!(mark(&app), None);
    assert!(held_folder_states(&mut app).bundles.is_empty());
    let (_, url, _) = step_until_parent_lanes_request(&app.host, &mut app.state);
    assert!(url.ends_with(LISTING), "{url}");
}

/// Whether sync is going to send the files of the note.
fn sends_files_of(app: &ProtoHarness, document_id: &str) -> bool {
    let sync = app.state.sync.as_ref().unwrap();
    let queued = format!("{:?}", sync.engine.scheduler());
    queued.contains(&format!("\"blob:{document_id}\""))
}

/// Sync runs already, so no start of it looks for what waits.
#[test]
fn a_file_that_waits_in_the_backup_is_sent_after_a_restore() {
    let mut app = signed_in();
    let mut keys = live_actor(&gen_keys(0x81), ORG_ID).credentials_proto("seed");
    keys.author.as_mut().unwrap().signer_device_id = Some("dev-1".to_owned());
    let _ = crate::test_host::sync_install_credentials_proto(&app.host, &mut app.state, &keys);
    let _ = call_ok(&app.host, &mut app.state, "syncStep", &json!({}));
    seed_doc_row(&app.host, "note-1", "doc-1", "vv-1");
    let waiting = r#"INSERT INTO "document_pending_attachments"
        (local_id, slot_id, name, storage_key, byte_length, content_sha256, created_at)
        VALUES ('note-1', 'slot-1', 'photo.png', 'blob-1', 3, 'aa', '2026-12-20T00:00:00.000Z')"#;
    run_sql(&app.host, waiting);
    let _ = call_ok(&app.host, &mut app.state, "syncStep", &json!({}));
    assert!(!sends_files_of(&app, "doc-1"));

    restore_own_backup(&mut app);
    assert!(sends_files_of(&app, "doc-1"));
}

/// The file says of each organization whether it is paused, and so does the server, which
/// is asked again: the file can be old.
#[test]
fn a_restore_brings_the_pauses_of_the_file() {
    for in_file in [true, false] {
        let mut app = signed_in();
        let _ = call_ok(&app.host, &mut app.state, "syncStep", &json!({}));
        pause(&mut app, in_file);
        let archive = export(&mut app);
        pause(&mut app, !in_file);
        assert_eq!(is_blocked(&app), !in_file);
        restore(&mut app, archive);

        assert!(is_blocked(&app), "nobody has read the pauses");
        let next = call_ok(&app.host, &mut app.state, "syncStep", &json!({}));
        assert_eq!(is_blocked(&app), in_file);
        let (_, _, url, _) = first_http(&next);
        assert!(url.ends_with(MEMBERSHIPS), "{url}");
    }
}

/// The second time, the server lists the same as before. Only the pauses are other ones than
/// the page shows.
#[test]
fn the_page_hears_that_the_server_has_corrected_the_pauses_of_the_file() {
    let mut app = signed_in();
    pause(&mut app, true);
    let archive = export(&mut app);
    let member = json!({
        "memberships": [{
            "organizationId": ORG_ID,
            "isPersonalOrganizationOwner": false,
            "syncPaused": false,
            "leaveRequestedAt": null,
        }],
        "revision": "rev-0",
    });
    let mut on_its_way = None;
    for time in ["first", "second"] {
        restore(&mut app, archive.clone());
        let step = match on_its_way {
            // This one counts no more.
            Some(id) => deliver_json(&app.host, &mut app.state, id, 200, &listed()),
            None => call_ok(&app.host, &mut app.state, "syncStep", &json!({})),
        };
        assert!(is_blocked(&app), "{time}: as in the file");
        let (asked, url) = next_request(&mut app, step);
        assert!(url.ends_with(MEMBERSHIPS), "{time}: {url}");
        let answered = deliver_json(&app.host, &mut app.state, asked, 200, &member);
        assert!(!is_blocked(&app), "{time}");
        let told = answered["effects"]
            .as_array()
            .unwrap()
            .iter()
            .any(|effect| {
                let slices = effect["sliceKeys"].as_array();
                slices.is_some_and(|keys| keys.iter().any(|key| key == "org-manager"))
            });
        assert!(told, "{time}: {answered}");
        on_its_way = answered["pendingHttpRequestId"].as_u64();
    }
}

/// Nobody stays signed in on a shared device because a backup was restored.
#[test]
fn a_sign_out_from_before_a_restore_ends_the_session() {
    for status in [200, 500] {
        let mut app = signed_in();
        let sent = crate::test_host::auth_op_proto(
            &app.host,
            &mut app.state,
            tearleads_proto::engine::v1::RemoteAuthWorkflowOperation::Logout,
        );
        let (id, _, url, _) = crate::test_host::find_proto_http(&sent).unwrap();
        assert!(url.ends_with("/auth/logout"), "{url}");
        restore_own_backup(&mut app);

        let ended = crate::test_host::deliver_http_json_proto(
            &app.host,
            &mut app.state,
            id,
            status,
            &json!({}),
        );
        assert!(!ended.authenticated, "{status}: {ended:?}");
    }
}

/// Whoever waits for the answer hears that it will not come.
#[test]
fn a_workflow_from_before_a_restore_ends_without_its_answer() {
    let read = crate::test_host::org_sync_read_model_req(ORG_ID, "u-1");
    let mut change = crate::test_host::org_op_req(
        tearleads_proto::engine::v1::RemoteOrgWorkflowOperation::LeaveOrganization,
    );
    change.organization_id = Some(ORG_ID.to_owned());
    change.withdraw = true;
    for (asked, code) in [
        (read, "replay_diverged"),
        // The server may have made the change.
        (change, "replay_diverged_outcome_unknown"),
    ] {
        let mut app = signed_in();
        let sent = crate::test_host::remote_org_proto(&app.host, &mut app.state, &asked);
        let (id, ..) = crate::test_host::find_proto_http(&sent).unwrap();
        restore_own_backup(&mut app);

        let ended = crate::test_host::deliver_http_json_proto(
            &app.host,
            &mut app.state,
            id,
            200,
            &json!({}),
        );
        let result = crate::test_host::last_remote_workflow_result(&ended);
        assert!(!result.ok, "{ended:?}");
        assert_eq!(result.error_code.as_deref(), Some(code), "{ended:?}");
        let may_have = result.server_may_have_committed == Some(true);
        assert_eq!(may_have, code.ends_with("unknown"), "{ended:?}");
    }
}
