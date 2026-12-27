//! Always-on active-organization read-model sync & `readModelCursor` ack
//! scenarios (#3424).

#![allow(clippy::unwrap_used)]

use serde_json::Value;

use crate::app_scenario_fixture::{Fixture, PHONE, settled_reconnect, settled_restart};
use crate::error::SimError;
use crate::request_log::RequestBudget;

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
