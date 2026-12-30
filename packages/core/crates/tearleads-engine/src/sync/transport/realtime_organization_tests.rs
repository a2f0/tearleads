//! When the server announces the changes of the declared organization.
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use serde_json::{Value, json};
use tearleads_client::ports::WebSocketFrame;

use crate::sync::realtime::RealtimeController;
use crate::sync::tests::sync_realtime_tests::MockWs;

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

#[test]
fn cursor_is_sent_on_declaration_and_emitted_only_for_matching_ack() {
    let (mut controller, mut ws) = (RealtimeController::new(), MockWs::new());
    let _ = controller
        .set_desired_organization_with_cursor(&mut ws, Some("org-1"), Some("cur-1"))
        .unwrap();
    connect(&mut controller, &mut ws, 0);
    let sent: Value = serde_json::from_str(ws.sent_frames.last().unwrap()).unwrap();
    assert_eq!(sent["type"], "known_organizations");
    assert_eq!(sent["readModelCursor"], "cur-1");
    let decl_id = sent["declarationId"].as_str().unwrap().to_owned();

    // Stale ack for an unknown declarationId emits no OrganizationAckEffect.
    let stale = WebSocketFrame::Text(
        json!({
            "type": "known_organizations_ack",
            "declarationId": "org-interest-999",
            "organizationId": "org-1",
            "authorized": true,
            "readModelCursor": "cur-9",
        })
        .to_string(),
    );
    let stale_fx = controller.on_ws_frame(&mut ws, &stale, &[], false).unwrap();
    assert!(stale_fx.organization_ack.is_none());

    // Ack whose organizationId does not match the declared org is dropped.
    let mismatched = WebSocketFrame::Text(
        json!({
            "type": "known_organizations_ack",
            "declarationId": decl_id,
            "organizationId": "org-other",
            "authorized": true,
            "readModelCursor": "cur-9",
        })
        .to_string(),
    );
    let mismatch_fx = controller
        .on_ws_frame(&mut ws, &mismatched, &[], false)
        .unwrap();
    assert!(mismatch_fx.organization_ack.is_none());
    assert_eq!(announced(&controller), None);

    // Matching ack emits OrganizationAckEffect with server readModelCursor.
    let matching = WebSocketFrame::Text(
        json!({
            "type": "known_organizations_ack",
            "declarationId": decl_id,
            "organizationId": "org-1",
            "authorized": true,
            "readModelCursor": "cur-2",
        })
        .to_string(),
    );
    let fx = controller
        .on_ws_frame(&mut ws, &matching, &[], false)
        .unwrap();
    let ack = fx.organization_ack.expect("matching ack emits effect");
    assert_eq!(ack.organization_id.as_deref(), Some("org-1"));
    assert!(ack.authorized);
    assert_eq!(ack.read_model_cursor.as_deref(), Some("cur-2"));

    // Updating cursor before reconnect sends the updated cursor on reopen.
    controller.on_socket_close(1);
    controller.set_desired_organization_cursor(Some("cur-2"));
    connect(&mut controller, &mut ws, 10_000_000);
    let resent: Value = serde_json::from_str(ws.sent_frames.last().unwrap()).unwrap();
    assert_eq!(resent["type"], "known_organizations");
    assert_eq!(resent["readModelCursor"], "cur-2");

    // Codec round-trip with and without readModelCursor.
    let with_cursor = crate::sync::ws_codec::WsClientDeclaration::KnownOrganizations {
        declaration_id: "org-decl-1".to_owned(),
        organization_ids: vec!["org-1".to_owned()],
        read_model_cursor: Some("cursor-1".to_owned()),
    };
    let encoded: Value = serde_json::from_str(&with_cursor.to_json_text().unwrap()).unwrap();
    assert_eq!(encoded["readModelCursor"], "cursor-1");
    let without_cursor = crate::sync::ws_codec::WsClientDeclaration::KnownOrganizations {
        declaration_id: "org-decl-2".to_owned(),
        organization_ids: vec!["org-1".to_owned()],
        read_model_cursor: None,
    };
    let encoded2: Value = serde_json::from_str(&without_cursor.to_json_text().unwrap()).unwrap();
    assert!(encoded2.get("readModelCursor").is_none());
    assert_eq!(
        crate::sync::ws_codec::parse_ws_server_message(
            r#"{"type":"known_organizations_ack","declarationId":"org-decl-1","organizationId":"org-1","authorized":true,"readModelCursor":"cursor-1"}"#
        )
        .unwrap(),
        crate::sync::ws_codec::WsServerMessage::KnownOrganizationsAck {
            declaration_id: "org-decl-1".to_owned(),
            organization_id: Some("org-1".to_owned()),
            authorized: true,
            read_model_cursor: Some("cursor-1".to_owned()),
        }
    );
}
