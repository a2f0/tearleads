//! Always-on active-organization read-model sync & `readModelCursor` ack
//! scenarios (#3424).

#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use serde_json::Value;
use tearleads_client::ports::HttpMethod;

use crate::AppWorld;
use crate::app_mutation_tests::{BOB_LAPTOP, send_json_request};
use crate::app_scenario_fixture::{Fixture, LAPTOP, PHONE, settled_reconnect, settled_restart};
use crate::error::SimError;
use crate::request_log::RequestBudget;
use crate::rng::SimClock;
use crate::server_http::SimHttpPort;

const ORG_READ_MODEL: &str = "GET /organizations/:organizationId/read-model";

#[test]
fn reconnect_with_unchanged_org_cursor_sends_zero_org_http() -> Result<(), SimError> {
    let mut app = Fixture::settled(0xA991_0342)?;
    app.expect_phone_reads("unchanged reconnect", settled_reconnect(), |app| {
        app.device(PHONE).lose_socket();
        Ok(())
    })?;
    let frames = app
        .world
        .server()?
        .ws_sessions
        .get(PHONE)
        .map(|s| s.observed_client_frames.clone())
        .unwrap_or_default();
    let declared_cursor = frames.iter().rev().find_map(|raw| {
        let val: Value = serde_json::from_str(raw).ok()?;
        (val.get("type").and_then(Value::as_str) == Some("known_organizations"))
            .then(|| {
                val.get("readModelCursor")
                    .and_then(Value::as_str)
                    .map(str::to_owned)
            })
            .flatten()
    });
    assert!(
        declared_cursor.is_some(),
        "reconnect must send readModelCursor in known_organizations"
    );
    app.expect_healthy(PHONE);
    Ok(())
}

#[test]
fn reconnect_after_org_cursor_advance_syncs_read_model_delta() -> Result<(), SimError> {
    let mut app = Fixture::settled(0xA991_0343)?;
    let org_id = app.device(PHONE).user.organization_id.clone();
    let advanced = app
        .world
        .server()?
        .advance_org_read_model_cursor(&org_id)
        .unwrap();
    let mark = app.world.mark_requests()?;
    app.expect_phone_reads(
        "reconnect after cursor advance",
        settled_reconnect().exactly(ORG_READ_MODEL, 1),
        |app| {
            app.device(PHONE).lose_socket();
            Ok(())
        },
    )?;
    let rm_req = app
        .world
        .server()?
        .requests
        .since(mark, PHONE)
        .into_iter()
        .find(|r| r.route == ORG_READ_MODEL)
        .unwrap();
    assert!(
        rm_req.path.contains("cursor="),
        "expected delta cursor query, got {}",
        rm_req.path
    );
    // Subsequent reconnect at the new cursor sends zero org read-model HTTP.
    app.expect_phone_reads("settled at new cursor", settled_reconnect(), |app| {
        app.device(PHONE).lose_socket();
        Ok(())
    })?;
    let frames = app
        .world
        .server()?
        .ws_sessions
        .get(PHONE)
        .map(|s| s.observed_client_frames.clone())
        .unwrap_or_default();
    assert!(
        frames.iter().any(|raw| raw.contains(&advanced)),
        "expected subsequent declaration to carry advanced cursor {advanced}"
    );
    app.expect_healthy(PHONE);
    Ok(())
}

#[test]
fn live_org_read_model_hint_syncs_without_opening_org_manager() -> Result<(), SimError> {
    let mut app = Fixture::settled(0xA991_0344)?;
    let org_id = app.device(PHONE).user.organization_id.clone();
    app.expect_phone_reads(
        "live org_read_model_changed hint",
        RequestBudget::none().exactly(ORG_READ_MODEL, 1),
        |app| {
            let mut srv = app.world.server()?;
            let _ = srv.advance_org_read_model_cursor(&org_id);
            srv.hint_org_read_model_changed(&org_id);
            Ok(())
        },
    )?;
    app.expect_healthy(PHONE);
    Ok(())
}

#[test]
fn paused_active_org_suppresses_declaration_and_sync_until_resumed() -> Result<(), SimError> {
    let mut app = Fixture::settled(0xA991_0345)?;
    let user_id = app.device(PHONE).user.user_id.clone();
    let org_id = app.device(PHONE).user.organization_id.clone();

    // Pause on server (as a non-personal org so server pause propagates) and
    // let PHONE observe the pause via memberships refresh.
    app.device(PHONE).close();
    app.world
        .server()?
        .set_membership_sync_paused(&user_id, &org_id, true, false);
    app.device(PHONE).open()?;
    app.device(PHONE).start_sync()?;
    app.world.settle()?;
    assert_eq!(
        app.world
            .server()?
            .ws_sessions
            .get(PHONE)
            .and_then(|s| s.declared_organization.clone()),
        None,
        "paused active org must clear its WebSocket declaration"
    );

    // Advance the cursor while paused: a restart must NOT declare or sync the org
    // (only root discovery runs, with 0 org read-model and 0 policy requests).
    app.expect_phone_restart(
        "restart while active org is already paused locally",
        settled_restart(),
        |app| {
            let _ = app.world.server()?.advance_org_read_model_cursor(&org_id);
            Ok(())
        },
    )?;
    assert_eq!(
        app.world
            .server()?
            .ws_sessions
            .get(PHONE)
            .and_then(|s| s.declared_organization.clone()),
        None,
        "paused active org must stay undeclared on subsequent restarts"
    );

    // Unpause and restart: PHONE re-declares the active org and catches up its cursor.
    let mark = app.world.mark_requests()?;
    app.device(PHONE).close();
    app.world
        .server()?
        .set_membership_sync_paused(&user_id, &org_id, false, false);
    app.device(PHONE).open()?;
    app.device(PHONE).start_sync()?;
    app.world.settle()?;
    let resumed_rm_calls = app
        .world
        .server()?
        .requests
        .since(mark, PHONE)
        .into_iter()
        .filter(|r| r.route == ORG_READ_MODEL)
        .count();
    assert_eq!(resumed_rm_calls, 1, "unpausing must sync read model once");
    assert_eq!(
        app.world
            .server()?
            .ws_sessions
            .get(PHONE)
            .and_then(|s| s.declared_organization.clone()),
        Some(org_id),
        "unpaused active org must be declared on WebSocket"
    );
    app.expect_healthy(PHONE);
    Ok(())
}

#[test]
fn non_founder_device_removal_advances_org_cursor_and_hints_comembers() -> Result<(), SimError> {
    const BOB_PHONE: &str = "bob-phone";
    let mut world = AppWorld::new(0xA991_0347, &[LAPTOP])?;
    let org_id = world.device(LAPTOP)?.user.organization_id.clone();
    let bob_uid = world.add_member_user(&[BOB_LAPTOP, BOB_PHONE])?;
    world.start_all()?;

    let alice_tok = world.device(LAPTOP)?.initial_session_token().to_owned();
    let mut http = SimHttpPort::new(
        "probe".to_owned(),
        std::sync::Arc::clone(&world.server),
        SimClock::new_root(610),
    );
    let rm_path = format!("/organizations/{org_id}/read-model");
    let (st0, snap0) = send_json_request(&mut http, HttpMethod::Get, &rm_path, &alice_tok, None);
    assert_eq!(st0, 200);
    let before_cursor = snap0["nextCursor"].as_str().unwrap().to_owned();
    let bob_epoch = |body: &Value| {
        body["lanes"]["directory"]["users"]
            .as_array()
            .unwrap()
            .iter()
            .find(|u| u["userId"] == bob_uid)
            .and_then(|u| u["userKeyEpoch"].as_u64())
    };
    assert_eq!(bob_epoch(&snap0), Some(1));
    let (st_delta, delta_before) = send_json_request(
        &mut http,
        HttpMethod::Get,
        &format!("{rm_path}?cursor={before_cursor}"),
        &alice_tok,
        None,
    );
    assert_eq!(st_delta, 200);
    assert_eq!(delta_before["mode"], "delta");

    // Non-founder Bob removes BOB_PHONE -> must advance Alice's org cursor and emit hint.
    let bob_phone_id = world.device(BOB_PHONE)?.enrollment()?.device_id;
    world.device(BOB_LAPTOP)?.remove_device(&bob_phone_id)?;
    let mut saw_key_epoch_hint = false;
    for _ in 0..64 {
        if let Some(ws) = world.server()?.ws_sessions.get(LAPTOP)
            && ws.outbound_frames.iter().any(|f| {
                f.contains("\"user_key_epoch_changed\"")
                    && f.contains(&bob_uid)
                    && f.contains("\"keyEpoch\":2")
            })
        {
            saw_key_epoch_hint = true;
            break;
        }
        if !world.deliver_one_step(BOB_LAPTOP)? {
            break;
        }
    }
    world.settle()?;
    assert!(
        saw_key_epoch_hint,
        "Alice's connected session must receive user_key_epoch_changed for Bob's epoch 2"
    );
    let (st_after, snap_after) = send_json_request(
        &mut http,
        HttpMethod::Get,
        &format!("{rm_path}?cursor={before_cursor}"),
        &alice_tok,
        None,
    );
    assert_eq!(st_after, 200);
    assert_eq!(snap_after["mode"], "snapshot");
    assert_ne!(snap_after["nextCursor"], before_cursor);
    assert!(bob_epoch(&snap_after).unwrap_or(0) >= 2);
    Ok(())
}
