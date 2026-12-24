//! A backup is restored while the engine waits for answers about the rows from before.
#![allow(clippy::unwrap_used, clippy::indexing_slicing)]

use serde_json::{Value, json};
use tearleads_client::repos::watermarks::{ContainerSyncLane, get_container_sync_watermark};
use tearleads_core::keying::base64::encode_canonical_base64;
use tearleads_proto::engine::v1::{
    ExportBackupRequest, ExportBackupResponse, RestoreBackupRequest, RestoreBackupResponse,
};

use crate::host_bridge::HostStoragePort;
use crate::tests_proto_dispatch::ProtoHarness;
use crate::tests_remote_auth_ops::{call_ok, deliver_json, first_http, setup_sync};
use crate::tests_root_membership::step_until_parent_lanes_request;

const LISTING: &str = "/containers/parent-lanes/query";
const READ_TO: &str = "folder-1";

fn signed_in() -> ProtoHarness {
    let (host, state) = setup_sync(true);
    let mut app = ProtoHarness { host, state };
    let key = json!({
        "blobKeyBase64": encode_canonical_base64(&[0x42_u8; 32]),
        "blobNamespace": "restore",
    });
    let _ = call_ok(&app.host, &mut app.state, "installBlobKey", &key);
    app
}

/// Restores what the device has just exported.
fn restore_own_backup(app: &mut ProtoHarness) {
    let mut export = ExportBackupRequest::default();
    export.allow_unencrypted = true;
    let service = "tearleads.engine.v1.EngineBackupService";
    let mut file: ExportBackupResponse = app
        .call(&format!("{service}/ExportBackup"), &export)
        .unwrap();
    let mut restore = RestoreBackupRequest::default();
    restore.archive = std::mem::take(&mut file.archive);
    restore.allow_unencrypted = true;
    let _: RestoreBackupResponse = app
        .call(&format!("{service}/RestoreBackup"), &restore)
        .unwrap();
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
    let _ = call_ok(&app.host, &mut app.state, "syncRequestCrawl", &json!({}));
    let (before, url, _) = step_until_parent_lanes_request(&app.host, &mut app.state);
    assert!(url.ends_with(LISTING), "{url}");
    restore_own_backup(&mut app);

    let next = deliver_json(&app.host, &mut app.state, before, 200, &listed());
    assert_eq!(mark(&app), None);
    let (again, _, url, _) = first_http(&next);
    assert!(url.ends_with(LISTING), "{url}");
    let _ = deliver_json(&app.host, &mut app.state, again, 200, &listed());
    assert_eq!(mark(&app).as_deref(), Some(READ_TO));
}

/// Nothing was on its way, and the device had read everything.
#[test]
fn the_engine_lists_everything_again_after_a_restore() {
    let mut app = signed_in();
    let _ = call_ok(&app.host, &mut app.state, "syncRequestCrawl", &json!({}));
    let (id, ..) = step_until_parent_lanes_request(&app.host, &mut app.state);
    let _ = deliver_json(&app.host, &mut app.state, id, 200, &listed());
    assert_eq!(mark(&app).as_deref(), Some(READ_TO));
    restore_own_backup(&mut app);

    assert_eq!(mark(&app), None);
    let next = call_ok(&app.host, &mut app.state, "syncStep", &json!({}));
    let (_, _, url, _) = first_http(&next);
    assert!(url.ends_with(LISTING), "{url}");
}

/// Whoever waits for the answer hears that it will not come.
#[test]
fn a_workflow_from_before_a_restore_ends_without_its_answer() {
    let mut app = signed_in();
    let read = json!({
        "operation": "syncReadModel",
        "organizationId": "11111111-1111-4111-8111-111111111111",
        "requesterUserId": "u-1",
    });
    let asked = call_ok(&app.host, &mut app.state, "remoteOrgWorkflow", &read);
    let (id, ..) = first_http(&asked);
    restore_own_backup(&mut app);

    let ended = deliver_json(&app.host, &mut app.state, id, 200, &json!({}));
    let result = &ended["lastWorkflowResult"];
    assert_eq!(result["ok"], false, "{ended}");
    assert_eq!(result["errorCode"], "replay_diverged", "{ended}");
}
