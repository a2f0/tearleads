//! Runtime tests for shared-org rotation triggers, mid-flight drops, and offline interruption.
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)]

use serde_json::json;
use tearleads_client::ports::{SqlQuery, StoragePort as _};
use tearleads_client::repos::device_enrollments::mark_pending_personal_org_rotation;
use tearleads_client::repos::key_looks::{OrganizationKeyLook, save_organization_key_look};
use tearleads_core::pqc::{ml_dsa87_keygen, ml_kem1024_keygen};
use tearleads_proto::Message as _;
use tearleads_proto::engine::v1::{
    IdentityPinProvenance, SetIdentityAccountBindingRequest, SetIdentityAccountBindingResponse,
};
use tearleads_proto::v1::{RpcRequest, RpcResponse, rpc_response};

use super::runtime_tests::{
    CAROL, CLUB_ORG, TEAM_ORG, connect_with_orgs, deliver_memberships, drain_root_crawl, pause_org,
    read_system_monitor_refusals, reopen_fresh_sync, seed_cached_refusals, seed_due_org,
};
use crate::host_bridge::{EngineHostCallbacks, HostStoragePort};
use crate::proto_dispatch::dispatch_engine_proto_with_state;
use crate::tests_remote_auth_ops::{call_ok, deliver_json};
use crate::tests_remote_pairing_fixtures::{
    MockAuthServer, RootKeys, TEST_USER_ID, drive_workflow,
};
use crate::tests_remote_unanswered_rotation::{Install, pending};
use crate::tests_wave8b_runtime::send_known_containers_ack;

fn pin_link_identity(install: &mut Install, user_id: &str) {
    let (sign_pk, _) = ml_dsa87_keygen(&[91_u8; 32]).unwrap();
    let (enc_pk, _) = ml_kem1024_keygen(&[92_u8; 64]).unwrap();
    let bind_req = RpcRequest {
        method: "tearleads.engine.v1.EngineOrgService/SetIdentityAccountBinding".to_owned(),
        payload: SetIdentityAccountBindingRequest {
            identity_trust_domain: "https://api.tearleads.test".to_owned(),
            user_id: user_id.to_owned(),
            signing_public_key: sign_pk,
            encapsulation_public_key: enc_pk,
            provenance: IdentityPinProvenance::Link.into(),
            first_seen_at: Some("2026-01-01T00:00:00Z".to_owned()),
        }
        .encode_to_vec(),
    };
    let raw = dispatch_engine_proto_with_state(
        &install.host,
        &mut install.state,
        &bind_req.encode_to_vec(),
    );
    let resp = RpcResponse::decode(raw.as_slice()).unwrap();
    let Some(rpc_response::Result::Payload(ref bytes)) = resp.result else {
        panic!("expected SetIdentityAccountBinding payload: {resp:?}");
    };
    let _ = SetIdentityAccountBindingResponse::decode(bytes.as_slice()).unwrap();
}

fn enrolled_sync_install() -> (RootKeys, MockAuthServer, Install) {
    let keys = RootKeys::new();
    let mut server = MockAuthServer::new(TEST_USER_ID);
    let mut laptop = Install::enroll(&mut server, &keys);
    reopen_fresh_sync(&mut laptop);
    (keys, server, laptop)
}

fn shared_rotation_due_at(inst: &Install) -> Option<u64> {
    inst.state
        .sync
        .as_ref()
        .unwrap()
        .shared_org_rotation
        .due_at_ms_for(Some(TEST_USER_ID), true, true)
}

#[test]
fn pausing_in_flight_look_drops_it_ignores_late_answer_and_unblocks_sync() {
    let (_keys, _server, mut laptop) = enrolled_sync_install();

    // CLUB_ORG sorts before TEAM_ORG, so CLUB_ORG starts first over HTTP while TEAM_ORG waits.
    seed_due_org(&laptop.host, CLUB_ORG);
    seed_due_org(&laptop.host, TEAM_ORG);
    connect_with_orgs(&mut laptop, &[(CLUB_ORG, false), (TEAM_ORG, false)]);

    laptop.host.advance_ms(50);
    let started = call_ok(&laptop.host, &mut laptop.state, "syncStep", &json!({}));
    let club_req = pending(&started).expect("expected CLUB_ORG HTTP request");
    assert_eq!(
        laptop
            .state
            .sync
            .as_ref()
            .unwrap()
            .shared_org_rotation
            .in_flight_target(),
        Some((TEST_USER_ID, CLUB_ORG))
    );

    // Pause CLUB_ORG while its HTTP request is in flight: workflow is dropped and slot freed.
    pause_org(&laptop.host, &mut laptop.state, CLUB_ORG, true);
    assert_eq!(
        laptop
            .state
            .sync
            .as_ref()
            .unwrap()
            .shared_org_rotation
            .in_flight_target(),
        None
    );

    // Delivering the late 503 response for dropped CLUB_ORG must NOT record a lane error,
    // and must immediately pump waiting TEAM_ORG without stalling sync.
    let after_late = deliver_json(
        &laptop.host,
        &mut laptop.state,
        club_req.id,
        503,
        &json!({ "error": "stale" }),
    );
    assert!(
        after_late["lastLaneErrors"]["shared_key_rotation:org-club"].is_null(),
        "dropped workflow must not record lane errors: {after_late}"
    );
    let team_req = pending(&after_late).expect("waiting TEAM_ORG must start when late reply lands");
    assert!(
        team_req.url.contains("/auth/device-states/"),
        "{}",
        team_req.url
    );
    assert_eq!(
        laptop
            .state
            .sync
            .as_ref()
            .unwrap()
            .shared_org_rotation
            .in_flight_target(),
        Some((TEST_USER_ID, TEAM_ORG))
    );
}

#[test]
fn offline_interrupts_in_flight_look_and_retries_after_reconnect() {
    let (_keys, _server, mut laptop) = enrolled_sync_install();
    seed_due_org(&laptop.host, TEAM_ORG);
    connect_with_orgs(&mut laptop, &[(TEAM_ORG, false)]);

    laptop.host.advance_ms(50);
    let started = call_ok(&laptop.host, &mut laptop.state, "syncStep", &json!({}));
    assert!(pending(&started).is_some());

    // Going offline interrupts the in-flight look cleanly without recording a lane failure.
    let offline = call_ok(
        &laptop.host,
        &mut laptop.state,
        "syncSetOnline",
        &json!({ "online": false }),
    );
    assert!(
        offline["lastLaneErrors"]["shared_key_rotation:org-team"].is_null(),
        "interrupted look must not record a failure: {offline}"
    );
    assert_eq!(
        laptop
            .state
            .sync
            .as_ref()
            .unwrap()
            .shared_org_rotation
            .in_flight_workflow_id(),
        None
    );

    // Returning online and re-acknowledging WS retries after min_interval (250ms).
    let back_online = call_ok(
        &laptop.host,
        &mut laptop.state,
        "syncSetOnline",
        &json!({ "online": true }),
    );
    let ticket_req = pending(&back_online).expect("ws ticket on reconnect");
    let _ = deliver_json(
        &laptop.host,
        &mut laptop.state,
        ticket_req.id,
        200,
        &json!({ "ticket": "ws-t2" }),
    );
    let opened = call_ok(&laptop.host, &mut laptop.state, "syncOnWsOpen", &json!({}));
    let send_text = opened["effects"]
        .as_array()
        .unwrap()
        .iter()
        .find(|e| e["type"] == "sendWebSocket")
        .and_then(|e| e["text"].as_str())
        .expect("declare_known_containers on ws open")
        .to_owned();
    let acked = send_known_containers_ack(&laptop.host, &mut laptop.state, &send_text);
    let mut after_ack = drain_root_crawl(&mut laptop, acked);
    if let Some(req) = pending(&after_ack)
        && req.url.contains("/organization-memberships")
    {
        after_ack = deliver_memberships(&mut laptop, req.id, &[(TEAM_ORG, false)]);
        let _ = drain_root_crawl(&mut laptop, after_ack);
    }

    laptop.host.advance_ms(250);
    let retried = call_ok(&laptop.host, &mut laptop.state, "syncStep", &json!({}));
    let retry_req = pending(&retried)
        .unwrap_or_else(|| panic!("interrupted look must retry after reconnect: {retried}"));
    assert!(
        retry_req.url.contains("/auth/device-states/"),
        "{}",
        retry_req.url
    );
}

#[test]
fn leaving_and_verified_pin_and_removal_drive_shared_org_rotation() {
    let keys = RootKeys::new();
    let mut server = MockAuthServer::new(TEST_USER_ID);
    let phone = Install::enroll(&mut server, &keys);
    let phone_id = phone.row().device_id;
    let mut laptop = Install::enroll(&mut server, &keys);
    reopen_fresh_sync(&mut laptop);

    let now = laptop.host.now_ms();
    seed_cached_refusals(
        &laptop.host,
        TEAM_ORG,
        now,
        &json!([{ "groupId": "grp-1", "userId": CAROL, "reason": "unverified" }]),
    );
    connect_with_orgs(&mut laptop, &[(TEAM_ORG, false)]);

    // First look settles synchronously via cached idle refusals (repeat = None => nothing due).
    laptop.host.advance_ms(50);
    let _ = call_ok(&laptop.host, &mut laptop.state, "syncStep", &json!({}));
    assert_eq!(
        read_system_monitor_refusals(&laptop.host, &mut laptop.state).len(),
        1
    );
    assert_eq!(shared_rotation_due_at(&laptop), None);

    // Pinning a verified Link identity wakes shared-org rotation (scheduled at last + min_interval).
    pin_link_identity(&mut laptop, CAROL);
    assert!(
        shared_rotation_due_at(&laptop).is_some(),
        "verified identity pin must arm shared-org rotation"
    );

    // Run that follow-up (settled again), then remove another device -> must wake shared orgs!
    laptop.host.advance_ms(250);
    let _ = call_ok(&laptop.host, &mut laptop.state, "syncStep", &json!({}));
    assert_eq!(shared_rotation_due_at(&laptop), None);
    let removed = laptop.start_removal(&keys, &phone_id);
    let done = drive_workflow(&laptop.host, &mut laptop.state, &mut server, removed);
    assert_eq!(done["lastWorkflowResult"]["ok"], true, "{done}");
    assert!(
        shared_rotation_due_at(&laptop).is_some(),
        "RemoveDevice must wake shared-org rotation"
    );

    // Leaving TEAM_ORG via memberships refresh clears its refusals immediately.
    let refresh_frame = call_ok(
        &laptop.host,
        &mut laptop.state,
        "syncOnWsFrame",
        &json!({ "text": format!(r#"{{"type":"organization_memberships_changed","userId":"{TEST_USER_ID}"}}"#) }),
    );
    let mem_req = pending(&refresh_frame).expect("memberships refresh after ws hint");
    let _ = deliver_memberships(&mut laptop, mem_req.id, &[]);
    assert_eq!(
        read_system_monitor_refusals(&laptop.host, &mut laptop.state),
        Vec::new()
    );
}

#[test]
fn quiet_shared_org_look_does_not_drain_while_foreground_read_is_in_flight() {
    let (_keys, _server, mut laptop) = enrolled_sync_install();

    seed_due_org(&laptop.host, TEAM_ORG);
    connect_with_orgs(&mut laptop, &[(TEAM_ORG, false)]);

    // Start a ForegroundConcurrent read while the shared-org look is still waiting
    // on after_connect (50 ms).
    let read_req_id = laptop.start_read_model_sync(CLUB_ORG);

    // Advance past after_connect while the foreground read is in flight: the quiet
    // shared-org look must defer without starting an orphaned exclusive drain lease.
    laptop.host.advance_ms(50);
    let stepped = call_ok(&laptop.host, &mut laptop.state, "syncStep", &json!({}));
    assert_eq!(
        stepped["canStartForegroundConcurrent"], true,
        "quiet shared-org look must not start an exclusive drain lease: {stepped}"
    );
    assert_eq!(
        laptop
            .state
            .sync
            .as_ref()
            .unwrap()
            .shared_org_rotation
            .in_flight_target(),
        None
    );

    // Queue a background crawl; once the foreground read finishes, the crawl must
    // start right away (not stall behind a 2s drain lease), followed by TEAM_ORG.
    let _ = call_ok(
        &laptop.host,
        &mut laptop.state,
        "syncRequestCrawl",
        &json!({}),
    );
    let after_read = laptop.deliver_transient_error(read_req_id);
    assert_eq!(
        after_read["canStartForegroundConcurrent"], true,
        "foreground read completion must not stay drained: {after_read}"
    );
    let crawl_req = pending(&after_read).expect("queued crawl must start right after read");
    assert!(
        crawl_req.url.contains("/containers/parent-lanes/query"),
        "{}",
        crawl_req.url
    );

    let after_crawl = drain_root_crawl(&mut laptop, after_read);
    let look_req = pending(&after_crawl).expect("shared-org look must start once truly quiet");
    assert!(
        look_req.url.contains("/auth/device-states/"),
        "{}",
        look_req.url
    );

    // Overdue path (`BusySlot::Drain`): advancing past `max_quiet_wait` (500 ms) while
    // a foreground read stays open MUST take a drain lease so steady reads cannot starve it.
    reopen_fresh_sync(&mut laptop);
    connect_with_orgs(&mut laptop, &[(TEAM_ORG, false)]);
    let overdue_read_id = laptop.start_read_model_sync(CLUB_ORG);
    laptop.host.advance_ms(550);
    let draining = call_ok(&laptop.host, &mut laptop.state, "syncStep", &json!({}));
    assert_eq!(
        draining["canStartForegroundConcurrent"], false,
        "overdue shared-org look must take an exclusive drain lease: {draining}"
    );
    let _ = call_ok(
        &laptop.host,
        &mut laptop.state,
        "syncRequestCrawl",
        &json!({}),
    );
    let after_overdue_read = laptop.deliver_transient_error(overdue_read_id);
    let overdue_look = pending(&after_overdue_read)
        .expect("overdue shared-org look must claim the slot ahead of queued crawl");
    assert!(
        overdue_look.url.contains("/auth/device-states/"),
        "{}",
        overdue_look.url
    );
}

#[test]
fn user_key_epoch_hint_wakes_only_orgs_listing_user_and_deduplicates() {
    let (_keys, _server, mut laptop) = enrolled_sync_install();
    let send_hint = |inst: &mut Install, user_id: &str, epoch: u32| {
        let frame = json!({
            "text": json!({ "type": "user_key_epoch_changed", "userId": user_id, "keyEpoch": epoch })
                .to_string(),
        });
        let _ = call_ok(&inst.host, &mut inst.state, "syncOnWsFrame", &frame);
    };

    // TEAM_ORG lists CAROL at epoch 1; CLUB_ORG does not. Both have fresh looks.
    seed_due_org(&laptop.host, TEAM_ORG);
    let now = laptop.host.now_ms();
    save_organization_key_look(
        &mut HostStoragePort::new(&laptop.host),
        TEAM_ORG,
        TEST_USER_ID,
        &OrganizationKeyLook {
            looked_at_ms: i64::try_from(now).unwrap(),
            feed_cursor: "cur-1".to_owned(),
            reasons_json: "[]".to_owned(),
            refusals_json: "[]".to_owned(),
            refused_times: 0,
        },
    )
    .unwrap();
    seed_cached_refusals(&laptop.host, CLUB_ORG, now, &json!([]));
    connect_with_orgs(&mut laptop, &[(CLUB_ORG, false), (TEAM_ORG, false)]);

    laptop.host.advance_ms(50);
    let _ = call_ok(&laptop.host, &mut laptop.state, "syncStep", &json!({}));
    assert_eq!(shared_rotation_due_at(&laptop), None);

    // Equal epoch (1) does not wake any org.
    send_hint(&mut laptop, CAROL, 1);
    assert_eq!(shared_rotation_due_at(&laptop), None);

    // Advancing epoch (2) wakes TEAM_ORG without any org read-model hint.
    send_hint(&mut laptop, CAROL, 2);
    assert_eq!(
        laptop
            .state
            .sync
            .as_ref()
            .unwrap()
            .hinted_user_key_epochs
            .get(CAROL),
        Some(&2)
    );
    assert!(
        shared_rotation_due_at(&laptop).is_some(),
        "hint must arm TEAM_ORG look"
    );

    // Duplicate epoch 2 is ignored after TEAM_ORG's look runs; CLUB_ORG is untouched.
    laptop.host.advance_ms(250);
    let _ = call_ok(&laptop.host, &mut laptop.state, "syncStep", &json!({}));
    assert_eq!(shared_rotation_due_at(&laptop), None);
    send_hint(&mut laptop, CAROL, 2);
    assert_eq!(shared_rotation_due_at(&laptop), None);

    // Own-user hint arms personal_org_rotation (observed as WaitingQuiet while HTTP is busy).
    mark_pending_personal_org_rotation(
        &mut HostStoragePort::new(&laptop.host),
        "https://api.tearleads.test",
        TEST_USER_ID,
        2,
        "2026-01-01T00:00:00Z",
    )
    .unwrap();
    laptop.state.sync.as_mut().unwrap().session_root_binding = Some((
        TEST_USER_ID.to_owned(),
        TEAM_ORG.to_owned(),
        "root-1".to_owned(),
    ));
    assert_eq!(
        laptop
            .state
            .sync
            .as_ref()
            .unwrap()
            .personal_org_rotation
            .due_at_ms_for(Some(TEST_USER_ID), true),
        None
    );
    let read_id = laptop.start_read_model_sync(CLUB_ORG);
    send_hint(&mut laptop, TEST_USER_ID, 2);
    assert!(
        laptop
            .state
            .sync
            .as_ref()
            .unwrap()
            .personal_org_rotation
            .due_at_ms_for(Some(TEST_USER_ID), true)
            .is_some(),
        "own-user hint must arm personal_org_rotation"
    );
    let _ = laptop.deliver_transient_error(read_id);

    // Storage lookup failure falls back to waking followed orgs so no wake-up is lost.
    HostStoragePort::new(&laptop.host)
        .exec(&SqlQuery {
            sql: r#"DROP TABLE "organization_read_model_directory_users""#.to_owned(),
            bindings: Vec::new(),
        })
        .unwrap();
    send_hint(&mut laptop, "dave", 2);
    assert!(
        shared_rotation_due_at(&laptop).is_some(),
        "directory lookup error must fall back to waking followed orgs"
    );

    // Going offline clears hinted epochs.
    let _ = call_ok(
        &laptop.host,
        &mut laptop.state,
        "syncSetOnline",
        &json!({ "online": false }),
    );
    assert!(
        laptop
            .state
            .sync
            .as_ref()
            .unwrap()
            .hinted_user_key_epochs
            .is_empty()
    );
}
