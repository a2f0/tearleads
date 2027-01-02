//! End-to-end `AppWorld` API-parity tests: session expiry & ML-DSA-87 renewal,
//! out-of-order HTTP responses & concurrent request races, replica lag
//! (`minLsn`), and live non-update realtime hints.

#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use std::sync::{Arc, Mutex};

use tearleads_proto::engine::v1 as pb;
use tearleads_proto::engine::v1::document_session_edit::Edit;
use tearleads_proto::engine::v1::host_effect::Effect;

use crate::app_network::{AppNetwork, Arrival, HttpDeliveryMode};
use crate::app_scenario_fixture::{Fixture, LAPTOP, PHONE};
use crate::error::SimError;
use crate::rng::{SimClock, SimRng};
use crate::server_http::SIM_API_ORIGIN;
use crate::server_types::SimServer;

const AUTH_CHALLENGE: &str = "POST /auth/challenge";
const AUTH_VERIFY: &str = "POST /auth/verify";
const MEMBERSHIPS: &str = "GET /organization-memberships";
const FOLDER_LISTING: &str = "POST /containers/parent-lanes/query";

#[test]
fn expired_session_renews_via_verified_ml_dsa87_and_converges() -> Result<(), SimError> {
    let mut app = Fixture::settled(0xA992_0001)?;
    let note = app.note.clone();
    // Expire PHONE's next authenticated request via the server fault toggle.
    app.world
        .server()?
        .faults
        .expire_next_session_requests
        .insert(PHONE.to_owned(), 1);
    let mark = app.world.mark_requests()?;

    app.device(LAPTOP)
        .write_text(&note, "Market\nmilk\nbread")?;
    app.device(PHONE)
        .write_text(&note, "Market\nmilk\ncheese")?;
    app.world.settle()?;

    let phone_reqs = app.world.server()?.requests.since(mark, PHONE);
    assert!(
        phone_reqs.iter().any(|r| r.route == AUTH_CHALLENGE
            && matches!(r.outcome, crate::SimRequestOutcome::Answered(200))),
        "expected PHONE to request /auth/challenge during session renewal: {phone_reqs:?}"
    );
    assert!(
        phone_reqs.iter().any(|r| r.route == AUTH_VERIFY
            && matches!(r.outcome, crate::SimRequestOutcome::Answered(200))),
        "expected PHONE to complete ML-DSA-87 /auth/verify during session renewal: {phone_reqs:?}"
    );
    {
        let srv = app.world.server()?;
        assert!(
            srv.audit.session_refresh_rejections >= 1,
            "expected at least one 401 session_refresh_required refusal"
        );
        assert_eq!(
            srv.audit.auth_signature_rejections, 0,
            "renewal signature must verify cleanly on the server"
        );
        assert_eq!(
            srv.audit.write_header_rejections, 0,
            "all writes must pass server-side ML-DSA-87 WriteHeader verification"
        );
    }

    let laptop_text = app.text(LAPTOP, &note);
    let phone_text = app.text(PHONE, &note);
    assert_eq!(laptop_text, phone_text);
    assert!(
        laptop_text.contains("bread") && laptop_text.contains("cheese"),
        "merged text missing concurrent edit after session renewal: {laptop_text}"
    );
    for dev in [PHONE, LAPTOP] {
        app.expect_healthy(dev);
    }
    Ok(())
}

#[test]
fn expired_session_on_ws_reconnect_renews_and_reattaches_realtime() -> Result<(), SimError> {
    let mut app = Fixture::settled(0xA992_0002)?;
    let note = app.note.clone();
    let phone_token = app.device(PHONE).initial_session_token().to_owned();

    // Expire PHONE's token and drop its WebSocket so /auth/ws-ticket gets 401.
    assert!(app.world.server()?.expire_session(&phone_token));
    let mark = app.world.mark_requests()?;
    app.device(PHONE).lose_socket();
    app.world.settle()?;

    let phone_reqs = app.world.server()?.requests.since(mark, PHONE);
    assert!(
        phone_reqs.iter().any(|r| r.route == "POST /auth/ws-ticket"
            && matches!(r.outcome, crate::SimRequestOutcome::Answered(401))),
        "expected /auth/ws-ticket to hit 401 session_refresh_required"
    );
    assert!(phone_reqs.iter().any(|r| r.route == AUTH_VERIFY));
    app.expect_healthy(PHONE);

    // Subsequent live edit from LAPTOP must arrive on the renewed socket.
    app.device(LAPTOP)
        .write_text(&note, "Market\nafter-renew")?;
    app.world.settle()?;
    assert_eq!(app.text(PHONE, &note), "Market\nafter-renew");
    app.expect_healthy(PHONE);
    Ok(())
}

#[test]
fn out_of_order_http_responses_and_held_request_races_converge() -> Result<(), SimError> {
    let mut app = Fixture::settled(0xA992_0003)?;
    let note = app.note.clone();
    let other_note = app.other_note.clone();

    // Hold PHONE's document sync requests while LAPTOP commits a concurrent edit,
    // and deliver all buffered HTTP responses in reverse order.
    app.device(PHONE)
        .set_http_delivery_mode(HttpDeliveryMode::ReverseResponses);
    app.device(PHONE).hold_http_matching("/sync");

    app.device(PHONE)
        .write_text(&note, "Groceries\nmilk\nphone-first")?;
    app.device(PHONE)
        .write_text(&other_note, "Books\nDune\nphone-second")?;
    // Deliver projection reads while /sync calls stay held before server execution.
    for _ in 0..8 {
        if !app.device(PHONE).deliver_next()? {
            break;
        }
    }
    assert!(
        app.device(PHONE).held_http_count() >= 1,
        "expected at least one /sync request held before server execution"
    );

    // LAPTOP commits concurrently to the same note BEFORE PHONE's held request runs.
    app.device(LAPTOP)
        .write_text(&note, "Groceries\nmilk\nlaptop-won-race")?;
    app.world.settle()?;

    // Release PHONE's held requests in FIFO order while ReverseResponses reorders responses.
    app.device(PHONE).clear_http_holds();
    let released = app.device(PHONE).release_held_http();
    assert!(released >= 1);
    app.world.settle()?;

    // Exercise reverse release with 2 concurrent held requests (background /sync
    // + foreground read-model sync) under FIFO response delivery and assert LIFO order.
    let (org_id, user_id) = {
        let user = &app.device(LAPTOP).user;
        (user.organization_id.clone(), user.user_id.clone())
    };
    app.device(LAPTOP)
        .set_http_delivery_mode(HttpDeliveryMode::Fifo);
    app.device(LAPTOP).hold_http_matching("/");
    app.device(LAPTOP)
        .write_text(&other_note, "Books\nDune\nphone-second\nlaptop-fifo")?;
    let mut rm_req = pb::RemoteOrgWorkflowRequest::default();
    rm_req.operation = pb::RemoteOrgWorkflowOperation::SyncReadModel.into();
    rm_req.organization_id = Some(org_id);
    rm_req.requester_user_id = Some(user_id);
    let _ = app.device(LAPTOP).sync_call(
        "tearleads.engine.v1.EngineRemoteWorkflowService/RemoteOrgWorkflow",
        &rm_req,
    )?;
    assert_eq!(
        app.device(LAPTOP).held_http_count(),
        2,
        "expected both /sync and /read-model requests held before reversed release"
    );
    let rev_mark = app.world.mark_requests()?;
    app.device(LAPTOP).clear_http_holds();
    assert_eq!(app.device(LAPTOP).release_held_http_reversed(), 2);
    let rev_routes: Vec<String> = app
        .world
        .server()?
        .requests
        .since(rev_mark, LAPTOP)
        .into_iter()
        .map(|r| r.route)
        .collect();
    assert_eq!(
        rev_routes,
        [
            "GET /organizations/:organizationId/read-model",
            "POST /documents/:documentId/sync",
        ],
        "LIFO release must execute /read-model before earlier /sync"
    );
    app.world.settle()?;

    let merged_note = app.text(LAPTOP, &note);
    assert_eq!(merged_note, app.text(PHONE, &note));
    assert!(
        merged_note.contains("phone-first") && merged_note.contains("laptop-won-race"),
        "expected both racing edits to survive: {merged_note}"
    );
    assert_eq!(
        app.text(LAPTOP, &other_note),
        "Books\nDune\nphone-second\nlaptop-fifo"
    );
    assert_eq!(
        app.text(PHONE, &other_note),
        "Books\nDune\nphone-second\nlaptop-fifo"
    );
    app.expect_healthy(PHONE);
    app.expect_healthy(LAPTOP);
    Ok(())
}

#[test]
fn seeded_shuffled_http_responses_converge_across_edits_and_attachments() -> Result<(), SimError> {
    let mut app = Fixture::settled(0xA992_0004)?;
    let (note, other_note, folder) = (app.note.clone(), app.other_note.clone(), app.folder.clone());
    app.device(LAPTOP)
        .set_http_delivery_mode(HttpDeliveryMode::SeededShuffle(SimRng::new(0x1111)));
    app.device(PHONE)
        .set_http_delivery_mode(HttpDeliveryMode::SeededShuffle(SimRng::new(0x2222)));

    app.device(LAPTOP)
        .write_text(&note, "Groceries\nmilk\napples")?;
    app.device(PHONE)
        .write_text(&other_note, "Books\nDune\nFoundation")?;
    app.device(LAPTOP)
        .attach_file(&note, "list.txt", b"apples and milk")?;
    app.device(PHONE).rename_folder(&folder, "Weekly")?;
    app.world.settle()?;

    assert_eq!(app.text(LAPTOP, &note), app.text(PHONE, &note));
    assert_eq!(app.text(LAPTOP, &other_note), app.text(PHONE, &other_note));
    assert_eq!(app.folder_names(LAPTOP), ["Home", "Weekly"]);
    assert_eq!(app.folder_names(PHONE), ["Home", "Weekly"]);
    assert_eq!(
        app.device(PHONE).read_file(&note, "list.txt")?,
        Some(b"apples and milk".to_vec())
    );
    app.expect_healthy(LAPTOP);
    app.expect_healthy(PHONE);
    Ok(())
}

#[test]
fn live_container_document_and_share_hints_sync_without_refresh() -> Result<(), SimError> {
    let mut app = Fixture::settled(0xA992_0005)?;
    let folder = app.folder.clone();
    let user_id = app.device(PHONE).user.user_id.clone();

    // 1. Live container_mutation_created wakes PHONE to discover a new folder.
    let live_folder = app.world.add_folder("LiveFolder")?;
    let root_id = app
        .world
        .server()?
        .containers
        .get(&folder)
        .and_then(|c| c.parent_id.clone());
    app.world.server()?.hint_container_mutation(
        &live_folder,
        "container.create",
        root_id.as_deref(),
        None,
        "2026-04-01T00:10:00.000Z",
        LAPTOP,
    );
    app.world.settle()?;
    assert_eq!(app.folder_names(PHONE), ["Home", "LiveFolder", "Plans"]);

    // 2. Live document_mutation_created wakes PHONE to discover a new note.
    let live_note = app.world.add_note(&folder, "LiveNote\nhello")?;
    app.world.server()?.hint_document_mutation(
        &live_note,
        std::slice::from_ref(&folder),
        "document.link",
        LAPTOP,
    );
    app.world.settle()?;
    assert_eq!(app.titles(PHONE), ["Books", "Groceries", "LiveNote"]);
    assert_eq!(app.text(PHONE, &live_note), "LiveNote\nhello");

    // 3. Live shared_with_you triggers a root parent-lane crawl on PHONE.
    let share_mark = app.world.mark_requests()?;
    app.world.server()?.hint_shared_with_you(&user_id);
    app.world.settle()?;
    let share_reqs = app.world.server()?.requests.since(share_mark, PHONE);
    assert!(
        share_reqs.iter().any(|r| r.route == FOLDER_LISTING),
        "expected shared_with_you hint to trigger root folder listing: {share_reqs:?}"
    );
    app.expect_healthy(PHONE);
    Ok(())
}

#[test]
fn live_detach_and_membership_hints_update_peer_state() -> Result<(), SimError> {
    let mut app = Fixture::settled(0xA992_0007)?;
    let note = app.note.clone();
    let user_id = app.device(PHONE).user.user_id.clone();
    let org_id = app.device(PHONE).user.organization_id.clone();

    // 1. Live attachment detach broadcasts hint so peer reconciles removal.
    app.device(LAPTOP)
        .attach_file(&note, "temp.txt", b"ephemeral")?;
    app.world.settle()?;
    assert_eq!(
        app.device(PHONE).read_file(&note, "temp.txt")?,
        Some(b"ephemeral".to_vec())
    );
    let session = app
        .device(LAPTOP)
        .slice(pb::DocumentSessionSliceParams {
            local_id: Some(note.clone()),
        })?
        .state;
    let slot_id = session
        .document
        .as_ref()
        .unwrap()
        .attachments
        .iter()
        .find(|a| a.name == "temp.txt")
        .unwrap()
        .slot_id
        .clone();
    let detach_mark = app.world.mark_requests()?;
    app.device(LAPTOP).edit_document(
        &note,
        Edit::RemoveAttachments(pb::RemoveAttachmentsSessionEdit {
            slot_ids: vec![slot_id],
        }),
    )?;
    app.world.settle()?;
    assert!(
        app.world
            .server()?
            .requests
            .since(detach_mark, LAPTOP)
            .iter()
            .any(|r| r.route == "POST /blobs/:blobId/attachment-bindings/:bindingId/detach"),
        "expected LAPTOP to call detach route"
    );
    assert_eq!(app.device(PHONE).read_file(&note, "temp.txt")?, None);

    // 2. Live organization_memberships_changed refreshes memberships and clears
    //    active org declaration when the server pauses the org.
    let mem_mark = app.world.mark_requests()?;
    {
        let mut srv = app.world.server()?;
        srv.set_membership_sync_paused(&user_id, &org_id, true, false);
        srv.hint_organization_memberships_changed(&user_id);
    }
    app.world.settle()?;
    let mem_reqs = app.world.server()?.requests.since(mem_mark, PHONE);
    assert!(
        mem_reqs.iter().any(|r| r.route == MEMBERSHIPS),
        "expected organization_memberships_changed to trigger GET /organization-memberships"
    );
    assert_eq!(
        app.world
            .server()?
            .ws_sessions
            .get(PHONE)
            .and_then(|s| s.declared_organization.clone()),
        None,
        "paused active org must be cleared after live memberships hint"
    );
    Ok(())
}

#[test]
fn replica_lag_min_lsn_recovers_after_transient_503_in_app_world() -> Result<(), SimError> {
    let mut app = Fixture::settled(0xA992_0006)?;
    let note = app.note.clone();

    // Commit one edit from PHONE so SQLite records `last_commit_lsn` and
    // subsequent pulls/syncs carry `minLsn`.
    app.device(PHONE)
        .write_text(&note, "Groceries\nmilk\nphone-seed")?;
    app.world.settle()?;

    // Inject transient replica lag on PHONE's next minLsn-bearing sync/pull.
    app.world
        .server()?
        .faults
        .replica_lag_responses_remaining
        .insert(PHONE.to_owned(), 2);
    let mark = app.world.mark_requests()?;

    app.device(LAPTOP)
        .write_text(&note, "Groceries\nmilk\nphone-seed\nlaptop-after-lag")?;
    app.world.settle()?;
    // Allow exponential lane backoff (2s, 4s) to fire so PHONE retries after replica catches up.
    app.world.wait_until(15_000, |world| {
        let state = world
            .device(PHONE)?
            .slice(pb::DocumentSessionSliceParams {
                local_id: Some(note.clone()),
            })?
            .state;
        Ok(state
            .document
            .is_some_and(|d| d.text.contains("laptop-after-lag")))
    })?;
    app.world.settle()?;

    let phone_reqs = app.world.server()?.requests.since(mark, PHONE);
    assert!(
        phone_reqs
            .iter()
            .any(|r| matches!(r.outcome, crate::SimRequestOutcome::Answered(503))),
        "expected PHONE to observe 503 replica lag before retrying: {phone_reqs:?}"
    );
    assert_eq!(app.world.server()?.audit.min_lsn_rejections, 2);
    assert_eq!(app.text(PHONE, &note), app.text(LAPTOP, &note));
    assert!(app.text(PHONE, &note).contains("laptop-after-lag"));
    app.expect_healthy(PHONE);
    app.expect_healthy(LAPTOP);
    Ok(())
}

#[test]
fn app_network_reorders_buffered_http_responses_deterministically() -> Result<(), SimError> {
    let server = Arc::new(Mutex::new(SimServer::default()));
    let clock = SimClock::new_root(0);
    let enqueue_and_drain = |mode: HttpDeliveryMode, count: u64| -> Result<Vec<u64>, SimError> {
        let mut net = AppNetwork::new("phone", &server, &clock);
        net.set_delivery_mode(mode);
        for request_id in 1..=count {
            net.execute(Effect::SendHttp(pb::SendHttpEffect {
                request_id,
                method: pb::SyncHttpMethod::Post.into(),
                url: format!("{SIM_API_ORIGIN}/auth/challenge"),
                headers: Vec::new(),
                body: Some(br#"{"fingerprint":"fp"}"#.to_vec()),
            }))?;
        }
        Ok(std::iter::from_fn(|| match net.next_arrival() {
            Some(Arrival::HttpResponse(id, _)) => Some(id),
            _ => None,
        })
        .collect())
    };
    assert_eq!(
        enqueue_and_drain(HttpDeliveryMode::ReverseResponses, 3)?,
        vec![3, 2, 1]
    );
    let a = enqueue_and_drain(HttpDeliveryMode::SeededShuffle(SimRng::new(0xCAFE_0001)), 6)?;
    let b = enqueue_and_drain(HttpDeliveryMode::SeededShuffle(SimRng::new(0xCAFE_0001)), 6)?;
    assert_eq!(a, b);
    assert_ne!(a, vec![1, 2, 3, 4, 5, 6]);
    Ok(())
}

#[test]
fn revoked_device_session_expiry_transitions_to_sign_in_required() -> Result<(), SimError> {
    let mut app = Fixture::settled(0xA992_0008)?;
    let user_id = app.device(PHONE).user.user_id.clone();
    let enrollment = app.device(PHONE).enrollment()?;
    let keys = tearleads_engine::auth::device_enrollment::decode_enrollment_keys(&enrollment)?;
    let phone_fp = tearleads_engine::sync::hex_lower(&tearleads_core::hash::sha256_bytes(
        &keys.signing_public_key,
    ));

    // Revoke PHONE's enrolled signing key AND expire all user sessions:
    // /auth/challenge returns 404 (Final), so SessionRenewal escalates to SignInRequired.
    {
        let mut srv = app.world.server()?;
        srv.revoke_signing_key(&phone_fp);
        assert!(srv.expire_user_sessions(&user_id) >= 2);
    }
    let mark = app.world.mark_requests()?;
    app.device(PHONE).lose_socket();
    app.world.settle()?;

    let phone_reqs = app.world.server()?.requests.since(mark, PHONE);
    assert!(
        phone_reqs.iter().any(|r| {
            r.route == AUTH_CHALLENGE
                && matches!(r.outcome, crate::SimRequestOutcome::Answered(404))
        }),
        "expected revoked device /auth/challenge to answer 404: {phone_reqs:?}"
    );
    let queues = app
        .device(PHONE)
        .slice(pb::SyncQueuesSliceParams::default())?
        .state;
    assert_eq!(
        queues.sync_status.expect("sync status").session_standing(),
        pb::SessionStanding::SignInRequired
    );
    Ok(())
}
