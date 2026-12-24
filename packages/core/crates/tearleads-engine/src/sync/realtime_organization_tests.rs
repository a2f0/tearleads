//! When the server announces the changes of the declared organization.
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use serde_json::{Value, json};
use tearleads_client::ports::WebSocketFrame;

use crate::sync::realtime::RealtimeController;
use crate::sync_realtime_tests::MockWs;

/// The declaration that was sent last.
fn declaration(ws: &MockWs) -> String {
    let sent = ws.sent_frames.iter().rev();
    let mut sent = sent.map(|frame| serde_json::from_str::<Value>(frame).unwrap());
    let sent = sent.find(|it| it["type"] == "known_organizations").unwrap();
    sent["declarationId"].as_str().unwrap().to_owned()
}

fn hear(controller: &mut RealtimeController, ws: &mut MockWs, frame: &Value) {
    let frame = WebSocketFrame::Text(frame.to_string());
    let _ = controller.on_ws_frame(ws, &frame, &[], false).unwrap();
}

fn answer(declaration_id: &str, is_authorized: bool) -> Value {
    json!({
        "type": "known_organizations_ack", "declarationId": declaration_id,
        "organizationId": "org-1", "authorized": is_authorized,
    })
}

fn announced(controller: &RealtimeController) -> Option<(&str, &str)> {
    let it = controller.announced_organization()?;
    Some((&it.organization_id, &it.declaration_id))
}

fn connect(controller: &mut RealtimeController, ws: &mut MockWs, now_ms: u64) {
    let origin = "https://api.tearleads.test";
    assert!(
        controller
            .connect_with_ticket(origin, "ticket", ws, now_ms)
            .unwrap()
    );
    ws.mark_open();
    controller.on_socket_open(ws, &[], false).unwrap();
}

/// A connection on which `org-1` is declared, and the declaration.
fn declared() -> (RealtimeController, MockWs, String) {
    let (mut controller, mut ws) = (RealtimeController::new(), MockWs::new());
    let _ = controller
        .set_desired_organization(&mut ws, Some("org-1"))
        .unwrap();
    connect(&mut controller, &mut ws, 0);
    let declaration = declaration(&ws);
    (controller, ws, declaration)
}

#[test]
fn only_a_confirmed_declaration_counts() {
    let (mut controller, mut ws, declaration) = declared();
    assert_eq!(announced(&controller), None, "nobody has confirmed it");
    for refused in [answer(&declaration, false), answer("org-interest-0", true)] {
        hear(&mut controller, &mut ws, &refused);
        assert_eq!(announced(&controller), None, "{refused}");
    }
    hear(&mut controller, &mut ws, &answer(&declaration, true));
    assert_eq!(
        announced(&controller),
        Some(("org-1", declaration.as_str()))
    );
}

#[test]
fn nothing_is_announced_after_the_access_or_the_connection_ends() {
    let revoked = |id: &str| json!({ "type": "organization_read_model_access_revoked", "organizationId": id });
    for (end, is_over) in [
        ("other", false),
        ("revoked", true),
        ("closed", true),
        ("offline", true),
    ] {
        let (mut controller, mut ws, declaration) = declared();
        hear(&mut controller, &mut ws, &answer(&declaration, true));
        match end {
            "other" => hear(&mut controller, &mut ws, &revoked("org-2")),
            "revoked" => hear(&mut controller, &mut ws, &revoked("org-1")),
            "closed" => controller.on_socket_close(1),
            _ => controller.suspend_for_offline(&mut ws),
        }
        assert_eq!(announced(&controller).is_none(), is_over, "{end}");
    }
}

/// Changes between two declarations are announced to nobody, so the second is not the first.
#[test]
fn each_declaration_is_another_one() {
    let (mut controller, mut ws, first) = declared();
    hear(&mut controller, &mut ws, &answer(&first, true));
    for organization_id in ["org-2", "org-1"] {
        let _ = controller
            .set_desired_organization(&mut ws, Some(organization_id))
            .unwrap();
        assert_eq!(announced(&controller), None, "{organization_id}");
    }
    let second = declaration(&ws);
    hear(&mut controller, &mut ws, &answer(&first, true));
    assert_eq!(announced(&controller), None, "an answer to the first");
    hear(&mut controller, &mut ws, &answer(&second, true));
    assert_eq!(announced(&controller), Some(("org-1", second.as_str())));

    controller.on_socket_close(1);
    connect(&mut controller, &mut ws, 10_000_000);
    let third = declaration(&ws);
    hear(&mut controller, &mut ws, &answer(&third, true));
    assert_eq!(announced(&controller), Some(("org-1", third.as_str())));
    assert!(first != second && second != third && first != third);
}
