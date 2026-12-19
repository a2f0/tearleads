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
