#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use serde_json::{Value, json};
use tearleads_client::ports::{PortError, WebSocketFrame, WebSocketPort, WebSocketState};
use tearleads_client::subsystems::containers::TreeCatchUpStatus;
use tearleads_client::sync::catchup::CatchUpState;

use crate::sync::http::{LoginWsTicket, SessionContext};
use crate::sync::realtime::{
    InterestContainerNode, RealtimeConnectionState, RealtimeController, RealtimeOutcomeKind,
    select_declared_root_ids,
};
use crate::sync_transport_tests::{ScriptedHttp, authed_client};
use crate::test_support::FixedClock;

pub(crate) struct MockWs {
    pub(crate) state: WebSocketState,
    pub(crate) connected_urls: Vec<String>,
    pub(crate) sent_frames: Vec<String>,
    pub(crate) closed_codes: Vec<Option<u16>>,
}

impl MockWs {
    pub(crate) fn new() -> Self {
        Self {
            state: WebSocketState::Closed,
            connected_urls: Vec::new(),
            sent_frames: Vec::new(),
            closed_codes: Vec::new(),
        }
    }

    pub(crate) fn mark_open(&mut self) {
        self.state = WebSocketState::Open;
    }
}

impl WebSocketPort for MockWs {
    fn connect(&mut self, url: &str) -> Result<(), PortError> {
        self.connected_urls.push(url.to_owned());
        self.state = WebSocketState::Connecting;
        Ok(())
    }

    fn send(&mut self, frame: WebSocketFrame) -> Result<(), PortError> {
        if let WebSocketFrame::Text(t) = frame {
            self.sent_frames.push(t);
        }
        Ok(())
    }

    fn close(&mut self, code: Option<u16>, _reason: Option<&str>) {
        self.closed_codes.push(code);
        self.state = WebSocketState::Closed;
    }

    fn state(&self) -> WebSocketState {
        self.state
    }
}

#[test]
fn select_declared_root_ids_prioritizes_top_level_and_caps_at_256() {
    let mut nodes = Vec::new();
    for i in 0..260 {
        nodes.push(InterestContainerNode {
            id: format!("nested-{i:03}"),
            parent_id: Some("missing-parent".to_owned()),
            root_lane_member: i < 10,
        });
    }
    for i in 0..3 {
        nodes.push(InterestContainerNode {
            id: format!("root-{i}"),
            parent_id: None,
            root_lane_member: true,
        });
    }
    let selected = select_declared_root_ids(&nodes);
    assert_eq!(selected.len(), 256);
    for i in 0..3 {
        assert!(selected.contains(&format!("root-{i}")));
    }
    for i in 0..10 {
        assert!(selected.contains(&format!("nested-{i:03}")));
    }
}

#[test]
#[allow(clippy::too_many_lines)]
fn realtime_controller_enforces_restart_probe_ack_barrier_and_remove_before_add() {
    let clock = FixedClock(10_000);
    let mut http = ScriptedHttp::new(vec![]);
    let mut client = authed_client(&mut http, &clock);
    client
        .set_session(SessionContext {
            user_id: "user-test".to_owned(),
            token: "tok-test".to_owned(),
            issued_at_ms: clock.0,
            login_ws_ticket: Some(LoginWsTicket {
                ticket: "ws-tkt-1".to_owned(),
                issued_at_ms: clock.0,
            }),
        })
        .unwrap();

    let mut ws = MockWs::new();
    let mut rt = RealtimeController::new();
    assert!(rt.connect_if_due(&mut client, &mut ws, 10_000).unwrap());
    assert_eq!(ws.connected_urls.len(), 1);
    assert!(ws.connected_urls[0].contains("ticket=ws-tkt-1"));

    // Socket opens while tree_ready == false -> MUST hold initial known_containers!
    ws.mark_open();
    let nodes_v1 = vec![
        InterestContainerNode {
            id: "ctr-1".to_owned(),
            parent_id: None,
            root_lane_member: true,
        },
        InterestContainerNode {
            id: "ctr-2".to_owned(),
            parent_id: None,
            root_lane_member: true,
        },
    ];
    rt.on_socket_open(&mut ws, &nodes_v1, false).unwrap();
    assert_eq!(ws.sent_frames.len(), 0);
    assert!(matches!(
        rt.connection_state(),
        RealtimeConnectionState::AwaitingTree { .. }
    ));

    // Tree hydrates -> sends initial known_containers and enters DeclaringInitial.
    rt.sync_interest(&mut ws, &nodes_v1, true).unwrap();
    assert_eq!(ws.sent_frames.len(), 1);
    let decl_json: Value = serde_json::from_str(&ws.sent_frames[0]).unwrap();
    assert_eq!(decl_json["type"], "known_containers");
    let decl_id = decl_json["declarationId"].as_str().unwrap().to_owned();

    // Matching ack latches Acknowledged barrier + CatchUpState + TreeCatchUpStatus.
    let ack_frame = WebSocketFrame::Text(
        json!({
            "type": "known_containers_ack",
            "declarationId": decl_id,
            "containerIds": ["ctr-1", "ctr-2"],
        })
        .to_string(),
    );
    let fx = rt
        .on_ws_frame(&mut ws, &ack_frame, &nodes_v1, true)
        .unwrap();
    assert_eq!(fx.outcome, RealtimeOutcomeKind::InitialAcknowledged);
    assert!(fx.crawl_root_lane);
    assert!(fx.refresh_organization_memberships);
    assert!(rt.is_acknowledged());
    assert!(matches!(
        rt.catch_up_state(),
        CatchUpState::AwaitingCrawl(_)
    ));
    assert_eq!(rt.tree_catch_up_status(), TreeCatchUpStatus::Owed);

    // Incremental change (drop ctr-2, add ctr-3) MUST send remove strictly BEFORE add!
    let nodes_v2 = vec![
        InterestContainerNode {
            id: "ctr-1".to_owned(),
            parent_id: None,
            root_lane_member: true,
        },
        InterestContainerNode {
            id: "ctr-3".to_owned(),
            parent_id: None,
            root_lane_member: true,
        },
    ];
    rt.sync_interest(&mut ws, &nodes_v2, true).unwrap();
    assert_eq!(ws.sent_frames.len(), 3);
    let rm_msg: Value = serde_json::from_str(&ws.sent_frames[1]).unwrap();
    let add_msg: Value = serde_json::from_str(&ws.sent_frames[2]).unwrap();
    assert_eq!(rm_msg["type"], "known_containers.remove");
    assert_eq!(rm_msg["containerIds"], json!(["ctr-2"]));
    assert_eq!(add_msg["type"], "known_containers.add");
    assert_eq!(add_msg["containerIds"], json!(["ctr-3"]));

    // ResyncRequired drops container from declared set; ContainerPathChanged keeps subscription.
    let resync_fx = rt
        .on_ws_frame(
            &mut ws,
            &WebSocketFrame::Text(
                json!({ "type": "resync_required", "containerIds": ["ctr-3"] }).to_string(),
            ),
            &nodes_v2,
            true,
        )
        .unwrap();
    assert!(resync_fx.reconcile_container_ids.contains("ctr-3"));
    assert!(!rt.declared_containers().contains("ctr-3"));

    let path_fx = rt
        .on_ws_frame(
            &mut ws,
            &WebSocketFrame::Text(
                json!({ "type": "container_path_changed", "containerIds": ["ctr-1"] }).to_string(),
            ),
            &nodes_v2,
            true,
        )
        .unwrap();
    assert!(
        path_fx
            .evict_writer_projection_container_ids
            .contains("ctr-1")
    );
    assert!(rt.declared_containers().contains("ctr-1"));

    // Malformed & binary frames drop fail-closed.
    assert_eq!(
        rt.on_ws_frame(
            &mut ws,
            &WebSocketFrame::Binary(vec![1, 2, 3]),
            &nodes_v2,
            true
        )
        .unwrap()
        .outcome,
        RealtimeOutcomeKind::DroppedMalformed
    );
    assert_eq!(
        rt.on_ws_frame(
            &mut ws,
            &WebSocketFrame::Text("{bad".to_owned()),
            &nodes_v2,
            true
        )
        .unwrap()
        .outcome,
        RealtimeOutcomeKind::DroppedMalformed
    );

    // Every close arms exponential backoff.
    rt.on_socket_close(20_000);
    assert!(matches!(
        rt.connection_state(),
        RealtimeConnectionState::Disconnected {
            next_reconnect_at_ms: 21_000,
            attempts: 1
        }
    ));

    // Repeated handshake failures MUST grow backoff exponentially (1s -> 2s -> 4s).
    let mut http_tkt = ScriptedHttp::new(vec![
        crate::sync_transport_tests::json_resp(200, &json!({ "ticket": "ws-tkt-2" })),
        crate::sync_transport_tests::json_resp(200, &json!({ "ticket": "ws-tkt-3" })),
    ]);
    let mut client2 = authed_client(&mut http_tkt, &clock);
    assert!(rt.connect_if_due(&mut client2, &mut ws, 21_000).unwrap());
    rt.on_socket_close(21_000);
    assert!(matches!(
        rt.connection_state(),
        RealtimeConnectionState::Disconnected {
            next_reconnect_at_ms: 23_000,
            attempts: 2
        }
    ));
    assert!(rt.connect_if_due(&mut client2, &mut ws, 23_000).unwrap());
    rt.on_socket_close(23_000);
    assert!(matches!(
        rt.connection_state(),
        RealtimeConnectionState::Disconnected {
            next_reconnect_at_ms: 27_000,
            attempts: 3
        }
    ));

    // A close that arrives after that is about a socket that is already gone.
    rt.on_socket_close(23_500);
    assert!(matches!(
        rt.connection_state(),
        RealtimeConnectionState::Disconnected {
            next_reconnect_at_ms: 27_000,
            attempts: 3
        }
    ));
}

#[test]
fn reconnect_crawl_tags_ignore_stale_finishes_and_advance_backoff_on_retry() {
    use tearleads_client::subsystems::containers::{
        ReconnectRefreshOutcome, ReconnectRefreshState,
    };

    let clock = FixedClock(10_000);
    let mut http = ScriptedHttp::new(vec![]);
    let mut client = authed_client(&mut http, &clock);
    client
        .set_session(SessionContext {
            user_id: "user-test".to_owned(),
            token: "tok-test".to_owned(),
            issued_at_ms: clock.0,
            login_ws_ticket: Some(LoginWsTicket {
                ticket: "ws-tkt-tag".to_owned(),
                issued_at_ms: clock.0,
            }),
        })
        .unwrap();
    let mut ws = MockWs::new();
    let mut rt = RealtimeController::new();
    let _ = rt.connect_if_due(&mut client, &mut ws, 10_000).unwrap();
    ws.mark_open();
    let nodes = vec![InterestContainerNode {
        id: "ctr-1".to_owned(),
        parent_id: None,
        root_lane_member: true,
    }];
    rt.on_socket_open(&mut ws, &nodes, true).unwrap();
    let decl: Value = serde_json::from_str(&ws.sent_frames[0]).unwrap();
    let decl_id = decl["declarationId"].as_str().unwrap();
    let _ = rt
        .on_ws_frame(
            &mut ws,
            &WebSocketFrame::Text(
                json!({
                    "type": "known_containers_ack",
                    "declarationId": decl_id,
                    "containerIds": ["ctr-1"],
                })
                .to_string(),
            ),
            &nodes,
            true,
        )
        .unwrap();

    let crawl1 = rt.record_reconnect_crawl_started();
    let stale_crawl2 = rt.record_reconnect_crawl_started();
    assert_ne!(crawl1, stale_crawl2);
    // Stale/duplicate crawl finishing MUST NOT settle Crawl1 or TreeCatchUpStatus!
    rt.record_reconnect_crawl_finished(
        stale_crawl2,
        ReconnectRefreshOutcome::Complete,
        true,
        10_100,
    );
    assert!(matches!(
        rt.reconnect_refresh_state(),
        ReconnectRefreshState::Crawling { .. }
    ));
    assert_eq!(rt.tree_catch_up_status(), TreeCatchUpStatus::Owed);

    // Real crawl1 failing with Retry advances to Backoff (1_000 ms deadline -> 11_200 ms)!
    rt.record_reconnect_crawl_finished(crawl1, ReconnectRefreshOutcome::Retry, false, 10_200);
    assert!(matches!(
        rt.reconnect_refresh_state(),
        ReconnectRefreshState::Backoff { .. }
    ));
    assert_eq!(rt.tree_catch_up_status(), TreeCatchUpStatus::Incomplete);

    // Before backoff deadline: poll returns false and stays in Backoff.
    assert!(!rt.poll_reconnect_refresh_retry(11_199));
    // At backoff deadline: poll fires Retry -> Pending, allowing a fresh retry crawl to complete!
    assert!(rt.poll_reconnect_refresh_retry(11_200));
    assert!(matches!(
        rt.reconnect_refresh_state(),
        ReconnectRefreshState::Pending { .. }
    ));
    let retry_crawl = rt.record_reconnect_crawl_started();
    rt.record_reconnect_crawl_finished(
        retry_crawl,
        ReconnectRefreshOutcome::Complete,
        true,
        11_300,
    );
    assert_eq!(rt.reconnect_refresh_state(), ReconnectRefreshState::Idle);
    assert_eq!(rt.tree_catch_up_status(), TreeCatchUpStatus::Complete);
    assert!(matches!(rt.catch_up_state(), CatchUpState::AwaitingTurn(_)));
    let wait_id = match rt.catch_up_state() {
        CatchUpState::AwaitingTurn(p) => p.listings.wait_id,
        _ => unreachable!(),
    };
    assert!(
        rt.record_catch_up_event(&tearleads_client::sync::catchup::CatchUpEvent::TurnTaken {
            wait_id
        })
    );
    assert_eq!(rt.catch_up_state(), &CatchUpState::Idle);

    // Pre-disconnect crawl tag is invalidated and refresh state resets cleanly on socket close.
    rt.on_socket_close(15_000);
    assert_eq!(rt.reconnect_refresh_state(), ReconnectRefreshState::Idle);
}

#[test]
fn connect_if_due_backs_off_when_ws_ticket_fails_url_construction() {
    let clock = FixedClock(10_000);
    let mut http = ScriptedHttp::new(vec![]);
    let mut client = authed_client(&mut http, &clock);
    client
        .set_session(SessionContext {
            user_id: "user-test".to_owned(),
            token: "tok-test".to_owned(),
            issued_at_ms: clock.0,
            login_ws_ticket: Some(LoginWsTicket {
                ticket: "bad ticket\n".to_owned(),
                issued_at_ms: clock.0,
            }),
        })
        .unwrap();
    let mut ws = MockWs::new();
    let mut rt = RealtimeController::new();
    assert!(rt.connect_if_due(&mut client, &mut ws, 10_000).is_err());
    assert!(matches!(
        rt.connection_state(),
        RealtimeConnectionState::Disconnected {
            next_reconnect_at_ms: 11_000,
            attempts: 1
        }
    ));
    assert!(!rt.connect_if_due(&mut client, &mut ws, 10_500).unwrap());
}

#[test]
fn disconnect_reconnect_and_re_ack_before_crawl_settles_preserves_catch_up_wait_id() {
    use tearleads_client::subsystems::containers::ReconnectRefreshOutcome;

    let clock = FixedClock(10_000);
    let mut http = ScriptedHttp::new(vec![
        crate::sync_transport_tests::json_resp(200, &json!({ "ticket": "ws-tkt-a" })),
        crate::sync_transport_tests::json_resp(200, &json!({ "ticket": "ws-tkt-b" })),
    ]);
    let mut client = authed_client(&mut http, &clock);
    let mut ws = MockWs::new();
    let mut rt = RealtimeController::new();
    let nodes = vec![InterestContainerNode {
        id: "ctr-1".to_owned(),
        parent_id: None,
        root_lane_member: true,
    }];

    // Connection 1 acknowledges (wait_id = 1, CatchUpState::AwaitingCrawl(wait_id=1)).
    assert!(rt.connect_if_due(&mut client, &mut ws, 10_000).unwrap());
    ws.mark_open();
    rt.on_socket_open(&mut ws, &nodes, true).unwrap();
    let d1: Value = serde_json::from_str(&ws.sent_frames[0]).unwrap();
    let _ = rt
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

    // Disconnect BEFORE crawl settles, then reconnect and re-ack!
    rt.on_socket_close(11_000);
    assert!(rt.connect_if_due(&mut client, &mut ws, 12_000).unwrap());
    ws.mark_open();
    rt.on_socket_open(&mut ws, &nodes, true).unwrap();
    let d2: Value = serde_json::from_str(&ws.sent_frames[1]).unwrap();
    let _ = rt
        .on_ws_frame(
            &mut ws,
            &WebSocketFrame::Text(
                json!({
                    "type": "known_containers_ack",
                    "declarationId": d2["declarationId"],
                    "containerIds": ["ctr-1"],
                })
                .to_string(),
            ),
            &nodes,
            true,
        )
        .unwrap();

    // Root crawl completes on connection 2 -> MUST settle CatchUpState::AwaitingCrawl -> AwaitingTurn!
    let crawl_id = rt.record_reconnect_crawl_started();
    rt.record_reconnect_crawl_finished(crawl_id, ReconnectRefreshOutcome::Complete, true, 12_100);
    assert_eq!(rt.tree_catch_up_status(), TreeCatchUpStatus::Complete);
    assert!(matches!(rt.catch_up_state(), CatchUpState::AwaitingTurn(_)));
}
