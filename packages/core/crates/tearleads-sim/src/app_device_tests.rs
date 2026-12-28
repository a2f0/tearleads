//! What an app device does when a step is refused or the network fails.

#![allow(clippy::unwrap_used)]

use std::sync::{Arc, Mutex};

use tearleads_proto::engine::v1 as pb;
use tearleads_proto::engine::v1::document_session_edit::Edit;
use tearleads_proto::engine::v1::host_effect::Effect;
use tearleads_proto::engine::v1::send_web_socket_effect::Frame;

use crate::app_network::{AppNetwork, Arrival};
use crate::app_rpc::rpc;
use crate::app_scenario_fixture::{Fixture, PHONE};
use crate::error::SimError;
use crate::rng::SimClock;
use crate::server_types::SimServer;

#[test]
fn an_open_app_is_not_opened_twice() -> Result<(), SimError> {
    let mut app = Fixture::settled(0xA991_0020)?;
    let phone = app.device(PHONE);
    assert!(phone.open().is_err());
    phone.close();
    phone.open()
}

#[test]
fn an_app_that_does_not_sync_yet_still_works() -> Result<(), SimError> {
    let mut app = Fixture::settled(0xA991_0023)?;
    let note = app.note.clone();
    app.expect_silent_phone("write before sync starts", |app| {
        let phone = app.device(PHONE);
        phone.close();
        phone.open()?;
        phone.write_text(&note, "Market\nmilk")?;
        phone.go_offline()?;
        phone.go_online()
    })?;
    assert_eq!(app.titles(PHONE), ["Books", "Market"]);
    assert_eq!(app.queued_updates(PHONE, &note), 1);
    Ok(())
}

#[test]
fn sync_started_offline_waits_for_the_network() -> Result<(), SimError> {
    let mut app = Fixture::settled(0xA991_0024)?;
    app.expect_silent_phone("open the app offline", |app| {
        let phone = app.device(PHONE);
        phone.go_offline()?;
        phone.close();
        phone.open()?;
        phone.start_sync()
    })?;
    let runtime = app.device(PHONE).slice(pb::RuntimeSliceParams {})?.state;
    assert!(!runtime.sync_initialized);

    app.device(PHONE).go_online()?;
    app.world.settle()?;
    app.expect_healthy(PHONE);
    Ok(())
}

#[test]
fn timers_fire_in_the_order_they_are_due() -> Result<(), SimError> {
    let server = Arc::new(Mutex::new(SimServer::default()));
    let clock = SimClock::new_root(0);
    let mut network = AppNetwork::new(PHONE, &server, &clock);
    for (timer_id, delay_ms) in [(1, 20), (2, 10)] {
        let timer = pb::ScheduleTimerEffect { timer_id, delay_ms };
        network.execute(Effect::ScheduleTimer(timer))?;
    }
    clock.advance(30);
    for expected in [2, 1] {
        assert!(matches!(network.next_arrival(), Some(Arrival::Timer(id)) if id == expected));
    }
    Ok(())
}

#[test]
fn a_refused_edit_leaves_no_session_open() -> Result<(), SimError> {
    let mut app = Fixture::settled(0xA991_0021)?;
    let note = app.note.clone();
    let phone = app.device(PHONE);
    let mut past_the_end = pb::SpliceTextSessionEdit::default();
    past_the_end.pos = 900;
    let past_the_end = Edit::SpliceText(past_the_end);
    assert!(phone.edit_document(&note, past_the_end).is_err());
    let close = pb::CloseDocumentSessionRequest {
        local_id: note,
        discard_unsaved: false,
    };
    let answer: pb::CloseDocumentSessionResponse =
        phone.call(rpc!(DocumentSession, CloseDocumentSession), &close)?;
    assert!(!answer.closed);
    Ok(())
}

#[test]
fn a_frame_the_network_drops_ends_the_socket() -> Result<(), SimError> {
    let server = Arc::new(Mutex::new(SimServer::default()));
    let mut network = AppNetwork::new(PHONE, &server, &SimClock::new_root(0));
    let ticket = ("ticket".to_owned(), "ada".to_owned());
    server.lock().unwrap().ws_tickets.extend([ticket]);
    network.execute(Effect::ConnectWebSocket(pb::ConnectWebSocketEffect {
        url: "wss://sim?ticket=ticket".to_owned(),
    }))?;
    assert!(matches!(
        network.next_arrival(),
        Some(Arrival::SocketOpened)
    ));

    let partitioned = [PHONE.to_owned()];
    let mut srv = server.lock().unwrap();
    srv.faults.partitioned_devices.extend(partitioned);
    drop(srv);
    network.execute(Effect::SendWebSocket(pb::SendWebSocketEffect {
        frame: Some(Frame::Text("{}".to_owned())),
    }))?;
    assert!(matches!(
        network.next_arrival(),
        Some(Arrival::SocketClosed(_))
    ));
    Ok(())
}

#[test]
fn stale_epoch_pull_and_invalid_link_set_mutations_are_rejected() -> Result<(), SimError> {
    use serde_json::json;

    use crate::app_atomicity_tests::setup_alpha_beta_with_bob;
    use crate::app_mutation_tests::send_post_json;
    use crate::app_scenario_fixture::LAPTOP;
    use crate::server_http::SimHttpPort;

    let (mut world, _bob, alpha, beta) = setup_alpha_beta_with_bob(0xB100_0011, &[LAPTOP])?;
    let note_local = world.device(LAPTOP)?.create_note(&alpha, "Epoch\nv1")?;
    world.settle()?;
    let doc_id = world
        .device(LAPTOP)?
        .server_document_id(&note_local)?
        .expect("note created");
    world
        .device(LAPTOP)?
        .move_document(&note_local, &alpha, &beta)?;
    world.settle()?;
    world
        .device(LAPTOP)?
        .write_text(&note_local, "Epoch\nv1\nv2")?;
    world.settle()?;
    assert_eq!(world.server()?.documents[&doc_id].content_key_epoch, 2);

    let alice_tok = world.device(LAPTOP)?.initial_session_token().to_owned();
    let mut http = SimHttpPort::new(
        "probe".to_owned(),
        Arc::clone(&world.server),
        SimClock::new_root(800),
    );
    // 1. Stale pull at contentKeyEpoch=1 when updates cite epoch 2 -> 409 document_sync_state_stale
    //    on BOTH /documents/:id/sync AND /documents/pulls/query (`syncPullResponse.ts:66-76`).
    let (st_sync, resp_sync) = send_post_json(
        &mut http,
        &format!("/documents/{doc_id}/sync"),
        &alice_tok,
        &json!({ "contentKeyEpoch": 1, "outgoingUpdates": [] }),
    );
    assert_eq!(st_sync, 409);
    assert_eq!(resp_sync["code"], "document_sync_state_stale");
    let (st_q, resp_q) = send_post_json(
        &mut http,
        "/documents/pulls/query",
        &alice_tok,
        &json!({ "items": [{ "documentId": doc_id, "contentKeyEpoch": 1 }] }),
    );
    assert_eq!(st_q, 200);
    assert_eq!(resp_q["results"][0]["failure"]["status"], 409);
    assert_eq!(
        resp_q["results"][0]["failure"]["body"]["code"],
        "document_sync_state_stale"
    );
    let (st_ok, resp_ok) = send_post_json(
        &mut http,
        &format!("/documents/{doc_id}/sync"),
        &alice_tok,
        &json!({ "contentKeyEpoch": 2, "outgoingUpdates": [] }),
    );
    assert_eq!(st_ok, 200);
    let hist = resp_ok["contentKeyBundles"].as_array().unwrap();
    assert_eq!(hist.len(), 1);
    assert_eq!(hist[0]["contentKeyEpoch"], 1);
    assert!(hist[0]["sealedKeyring"].is_null());

    assert_invalid_link_set_cases(&mut world, &mut http, &alice_tok, &doc_id, &alpha, &beta)
}

fn assert_invalid_link_set_cases(
    world: &mut crate::AppWorld,
    http: &mut crate::server_http::SimHttpPort,
    alice_tok: &str,
    doc_id: &str,
    alpha: &str,
    beta: &str,
) -> Result<(), SimError> {
    use serde_json::json;

    use crate::app_authz_parity_tests::sign_test_event;
    use crate::app_mutation_tests::{enrolled_mutation_author, send_post_json};
    use crate::app_scenario_fixture::LAPTOP;

    let org_id = world.device(LAPTOP)?.user.organization_id.clone();
    let author = enrolled_mutation_author(world, LAPTOP, &org_id)?;
    let (doc_mh, alpha_mh, beta_mh, meta_id, meta_mh) = {
        let srv = world.server()?;
        let mid = srv.containers[alpha].metadata_document_id.clone();
        (
            srv.documents[doc_id].manifest_hash.clone(),
            srv.containers[alpha].manifest_hash.clone(),
            srv.containers[beta].manifest_hash.clone(),
            mid.clone(),
            srv.documents[&mid].manifest_hash.clone(),
        )
    };
    let cases = [
        (
            doc_id,
            doc_mh.as_str(),
            beta,
            beta_mh.as_str(),
            "link",
            "document.link",
            "00000000-0000-4000-8000-000000000131",
        ),
        (
            doc_id,
            doc_mh.as_str(),
            alpha,
            alpha_mh.as_str(),
            "unlink",
            "document.unlink",
            "00000000-0000-4000-8000-000000000132",
        ),
        (
            doc_id,
            doc_mh.as_str(),
            beta,
            beta_mh.as_str(),
            "unlink",
            "document.unlink",
            "00000000-0000-4000-8000-000000000133",
        ),
        (
            meta_id.as_str(),
            meta_mh.as_str(),
            beta,
            beta_mh.as_str(),
            "link",
            "document.link",
            "00000000-0000-4000-8000-000000000134",
        ),
    ];
    for (did, prev_mh, cid, cmh, route, ev_type, ev_id) in cases {
        let body = json!({
            "blobRewraps": [], "containerId": cid, "containerManifestHash": cmh, "eventType": ev_type,
        });
        let cmh_owned = cmh.to_owned();
        let (ev, _) = sign_test_event(
            &mut world.rng,
            &author,
            (
                "document",
                did,
                ev_type,
                Some(prev_mh),
                std::slice::from_ref(&cmh_owned),
                ev_id,
            ),
            &body,
        );
        let (st, resp) = send_post_json(
            http,
            &format!("/documents/{did}/{route}"),
            alice_tok,
            &json!({ "body": body, "event": ev }),
        );
        assert_eq!(st, 409, "case {ev_id} ({route}) must fail with 409: {resp}");
    }
    Ok(())
}
