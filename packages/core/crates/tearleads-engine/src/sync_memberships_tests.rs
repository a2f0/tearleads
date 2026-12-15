#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use serde_json::{Value, json};
use tearleads_client::ports::WebSocketFrame;

use crate::sync::realtime::{InterestContainerNode, RealtimeController};
use crate::sync::ws_codec::{WsClientDeclaration, WsServerMessage, parse_ws_server_message};
use crate::sync_realtime_tests::MockWs;
use crate::sync_transport_tests::{ScriptedHttp, authed_client, json_resp};
use crate::test_support::FixedClock;

#[test]
fn ws_known_containers_memberships_revision_codec() {
    let decl = WsClientDeclaration::KnownContainers {
        container_ids: vec!["c1".to_owned()],
        declaration_id: Some("decl-1".to_owned()),
        organization_memberships_revision: Some("rev-1".to_owned()),
    };
    let encoded = decl.to_json_text().unwrap();
    let v: Value = serde_json::from_str(&encoded).unwrap();
    assert_eq!(v["type"], "known_containers");
    assert_eq!(v["declarationId"], "decl-1");
    assert_eq!(v["organizationMembershipsRevision"], "rev-1");

    assert_eq!(
        parse_ws_server_message(
            r#"{"type":"known_containers_ack","containerIds":["c1"],"declarationId":"d1","organizationMembershipsRevision":"rev-1"}"#
        )
        .unwrap(),
        WsServerMessage::KnownContainersAck {
            container_ids: vec!["c1".to_owned()],
            declaration_id: "d1".to_owned(),
            organization_memberships_revision: Some("rev-1".to_owned()),
        }
    );
    // Out-of-bound revisions fail soft to None instead of dropping the ack frame.
    let overlong_rev = "x".repeat(129);
    let overlong_ack = format!(
        r#"{{"type":"known_containers_ack","containerIds":["c1"],"declarationId":"d1","organizationMembershipsRevision":"{overlong_rev}"}}"#
    );
    assert_eq!(
        parse_ws_server_message(&overlong_ack).unwrap(),
        WsServerMessage::KnownContainersAck {
            container_ids: vec!["c1".to_owned()],
            declaration_id: "d1".to_owned(),
            organization_memberships_revision: None,
        }
    );
}

#[test]
fn realtime_reconnect_skips_memberships_refresh_only_when_ack_revision_matches() {
    let clock = FixedClock(10_000);
    let mut http = ScriptedHttp::new(vec![
        json_resp(200, &json!({ "ticket": "t-rev-1" })),
        json_resp(200, &json!({ "ticket": "t-rev-2" })),
        json_resp(200, &json!({ "ticket": "t-rev-3" })),
    ]);
    let mut client = authed_client(&mut http, &clock);
    let mut ws = MockWs::new();
    let mut rt = RealtimeController::new();
    let nodes = vec![InterestContainerNode {
        id: "ctr-1".to_owned(),
        parent_id: None,
        root_lane_member: true,
    }];

    // First connect holds no revision -> declaration omits it, ack omits it -> refresh owed.
    assert!(rt.connect_if_due(&mut client, &mut ws, 10_000).unwrap());
    ws.mark_open();
    rt.on_socket_open(&mut ws, &nodes, true).unwrap();
    let d1: Value = serde_json::from_str(&ws.sent_frames[0]).unwrap();
    assert!(d1.get("organizationMembershipsRevision").is_none());
    let fx1 = rt
        .on_ws_frame(
            &mut ws,
            &WebSocketFrame::Text(
                json!({
                    "type": "known_containers_ack",
                    "declarationId": d1["declarationId"],
                    "containerIds": ["ctr-1"],
                })
                .to_string(),
            ),
            &nodes,
            true,
        )
        .unwrap();
    assert!(fx1.refresh_organization_memberships);

    // Hold revision "rev-1", suspend for offline, reconnect -> sends "rev-1", ack echoes "rev-1" -> NO refresh!
    rt.set_applied_memberships_revision(Some("rev-1".to_owned()));
    rt.suspend_for_offline(&mut ws);
    assert_eq!(rt.applied_memberships_revision(), Some("rev-1"));
    assert!(rt.connect_if_due(&mut client, &mut ws, 11_000).unwrap());
    ws.mark_open();
    rt.on_socket_open(&mut ws, &nodes, true).unwrap();
    let d2: Value = serde_json::from_str(&ws.sent_frames[1]).unwrap();
    assert_eq!(d2["organizationMembershipsRevision"], "rev-1");
    let fx2 = rt
        .on_ws_frame(
            &mut ws,
            &WebSocketFrame::Text(
                json!({
                    "type": "known_containers_ack",
                    "declarationId": d2["declarationId"],
                    "containerIds": ["ctr-1"],
                    "organizationMembershipsRevision": "rev-1",
                })
                .to_string(),
            ),
            &nodes,
            true,
        )
        .unwrap();
    assert!(!fx2.refresh_organization_memberships);

    // Reconnect again while server moved to "rev-2" -> refresh IS owed!
    rt.suspend_for_offline(&mut ws);
    assert!(rt.connect_if_due(&mut client, &mut ws, 12_000).unwrap());
    ws.mark_open();
    rt.on_socket_open(&mut ws, &nodes, true).unwrap();
    let d3: Value = serde_json::from_str(&ws.sent_frames[2]).unwrap();
    assert_eq!(d3["organizationMembershipsRevision"], "rev-1");
    let fx3 = rt
        .on_ws_frame(
            &mut ws,
            &WebSocketFrame::Text(
                json!({
                    "type": "known_containers_ack",
                    "declarationId": d3["declarationId"],
                    "containerIds": ["ctr-1"],
                    "organizationMembershipsRevision": "rev-2",
                })
                .to_string(),
            ),
            &nodes,
            true,
        )
        .unwrap();
    assert!(fx3.refresh_organization_memberships);
}
