//! Server-side API parity tests for replica lag (`minLsn`) enforcement and
//! per-recipient scoped non-update realtime hints (`hintScoping.ts`).

#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use std::sync::{Arc, Mutex};

use serde_json::{Value, json};
use tearleads_client::ports::{WebSocketFrame, WebSocketPort as _};

use crate::rng::SimClock;
use crate::server_http::SimHttpPort;
use crate::server_parity_tests::send_json;
use crate::server_types::{SimServer, SimServerContainer, SimServerDocument};
use crate::server_verify::parse_wal_lsn;
use crate::server_ws::SimWebSocketPort;

const NOW: &str = "2026-04-01T00:00:00.000Z";
const MIN_LSN_ERR: &str = "Requested minimum commit LSN has not been reached";

fn lsn_test_server() -> (Arc<Mutex<SimServer>>, SimHttpPort) {
    let mut srv = SimServer::default();
    srv.sessions.insert("tok".to_owned(), "ada".to_owned());
    srv.containers.insert(
        "root".to_owned(),
        SimServerContainer::test_stub("root", "org", None, NOW),
    );
    for doc_id in ["doc-a", "doc-b"] {
        srv.documents.insert(
            doc_id.to_owned(),
            SimServerDocument::test_stub(doc_id, "org", "root", NOW),
        );
    }
    srv.next_seq = 10;
    let server = Arc::new(Mutex::new(srv));
    let http = SimHttpPort::new(
        "laptop".to_owned(),
        Arc::clone(&server),
        SimClock::new_root(0),
    );
    (server, http)
}

#[test]
fn replica_lag_min_lsn_rolls_back_sync_and_validates_syntax() {
    assert_eq!(parse_wal_lsn("0/10"), Some(0x10));
    assert_eq!(parse_wal_lsn("1/0000000A"), Some((1_u64 << 32) | 0x0A));
    for invalid in ["+1/0", "0/+1", "not-an-lsn", "0/", "/1", "123456789/0"] {
        assert_eq!(parse_wal_lsn(invalid), None, "expected invalid: {invalid}");
    }

    let (server, mut http) = lsn_test_server();

    // 1. Malformed minLsn returns 400 without consuming seeded transient lag counters.
    server
        .lock()
        .unwrap()
        .faults
        .replica_lag_responses_remaining
        .insert("laptop".to_owned(), 1);
    for bad_lsn in ["+1/0", ""] {
        let (status, bad) = send_json(
            &mut http,
            "/documents/doc-a/sync",
            Some("tok"),
            &json!({ "minLsn": bad_lsn }),
        );
        assert_eq!(
            (status, bad["code"].as_str()),
            (400, Some("invalid_request"))
        );
    }
    assert_eq!(
        server
            .lock()
            .unwrap()
            .faults
            .replica_lag_responses_remaining
            .remove("laptop"),
        Some(1)
    );

    // 2. Unsatisfied minLsn rolls back outgoing updates with 503.
    let (status, resp) = send_json(
        &mut http,
        "/documents/doc-a/sync",
        Some("tok"),
        &json!({
            "minLsn": "0/FF",
            "outgoingUpdates": [{ "id": "u-lag", "plaintextHash": "h" }],
        }),
    );
    assert_eq!((status, resp["error"].as_str()), (503, Some(MIN_LSN_ERR)));
    assert!(server.lock().unwrap().documents["doc-a"].updates.is_empty());

    // 3. Satisfied minLsn succeeds and commits; conflict (409) wins over unsatisfied minLsn (503).
    let current = server.lock().unwrap().current_lsn();
    let (status, _) = send_json(
        &mut http,
        "/documents/doc-a/sync",
        Some("tok"),
        &json!({
            "minLsn": current,
            "outgoingUpdates": [{ "id": "u-ok", "plaintextHash": "h" }],
        }),
    );
    assert_eq!(status, 200);
    assert_eq!(server.lock().unwrap().documents["doc-a"].updates.len(), 1);
    let (status, conflict) = send_json(
        &mut http,
        "/documents/doc-a/sync",
        Some("tok"),
        &json!({
            "minLsn": "0/FF",
            "outgoingUpdates": [{ "id": "u-ok", "plaintextHash": "different" }],
        }),
    );
    assert_eq!(
        (status, conflict["code"].as_str()),
        (409, Some("document_sync_update_id_conflict"))
    );
}

#[test]
fn replica_lag_batch_pulls_decide_once_per_request_and_defer_mixed() {
    let (server, mut http) = lsn_test_server();

    // 1. Malformed or empty minLsn in any item rejects the whole batch with 400
    //    without consuming seeded transient lag counters (`documentPullQuery.ts`).
    server
        .lock()
        .unwrap()
        .faults
        .replica_lag_responses_remaining
        .insert("laptop".to_owned(), 1);
    for bad_lsn in ["", "+1/0"] {
        let (status, bad) = send_json(
            &mut http,
            "/documents/pulls/query",
            Some("tok"),
            &json!({
                "items": [
                    { "documentId": "doc-a", "minLsn": "0/4" },
                    { "documentId": "doc-b", "minLsn": bad_lsn },
                ]
            }),
        );
        assert_eq!(
            (status, bad["code"].as_str()),
            (400, Some("invalid_request"))
        );
    }
    assert_eq!(
        server
            .lock()
            .unwrap()
            .faults
            .replica_lag_responses_remaining
            .get("laptop")
            .copied(),
        Some(1)
    );

    // 2. Transient lag is evaluated once per HTTP request, giving consistent answers across items
    //    and counting each lagging batch item in `audit.min_lsn_rejections`.
    let same_lsn_batch = json!({
        "items": [
            { "documentId": "doc-a", "minLsn": "0/4" },
            { "documentId": "doc-b", "minLsn": "0/4" },
        ]
    });
    assert_eq!(
        send_json(
            &mut http,
            "/documents/pulls/query",
            Some("tok"),
            &same_lsn_batch
        )
        .0,
        503
    );
    assert_eq!(server.lock().unwrap().audit.min_lsn_rejections, 2);
    assert_eq!(
        send_json(
            &mut http,
            "/documents/pulls/query",
            Some("tok"),
            &same_lsn_batch
        )
        .0,
        200
    );

    // 2. Mixed ceiling batch defers only lagging items; all-lagging returns 503.
    server.lock().unwrap().faults.replica_lsn_ceiling = Some(5);
    let (status, mixed) = send_json(
        &mut http,
        "/documents/pulls/query",
        Some("tok"),
        &json!({
            "items": [
                { "documentId": "doc-a", "minLsn": "0/4" },
                { "documentId": "doc-b", "minLsn": "0/9" },
            ]
        }),
    );
    assert_eq!(status, 200);
    assert!(mixed["results"][0].get("sync").is_some());
    assert_eq!(
        mixed["results"][1],
        json!({ "documentId": "doc-b", "deferred": true })
    );
    let (status, resp) = send_json(
        &mut http,
        "/documents/pulls/query",
        Some("tok"),
        &json!({
            "items": [
                { "documentId": "doc-a", "minLsn": "0/9" },
                { "documentId": "doc-b", "minLsn": "0/A" },
            ]
        }),
    );
    assert_eq!((status, resp["error"].as_str()), (503, Some(MIN_LSN_ERR)));
}

fn connect_ws(
    server: &Arc<Mutex<SimServer>>,
    dev: &str,
    ticket: &str,
    folders: &[&str],
    declare_org: bool,
) -> SimWebSocketPort {
    let mut ws = SimWebSocketPort::new(dev.to_owned(), Arc::clone(server));
    ws.connect(&format!("wss://sim?ticket={ticket}")).unwrap();
    assert!(ws.complete_handshake());
    let decl = json!({
        "type": "known_containers",
        "declarationId": format!("d-{dev}"),
        "containerIds": folders,
    });
    ws.send(WebSocketFrame::Text(decl.to_string())).unwrap();
    let _ = ws.pop_next_server_frame().expect("container ack");
    if declare_org {
        let org_decl = json!({
            "type": "known_organizations",
            "declarationId": format!("o-{dev}"),
            "organizationIds": ["org-1"],
        });
        ws.send(WebSocketFrame::Text(org_decl.to_string())).unwrap();
        let _ = ws.pop_next_server_frame().expect("org ack");
    }
    ws
}

fn drain_ws_json(ws: &SimWebSocketPort) -> Vec<Value> {
    std::iter::from_fn(|| match ws.pop_next_server_frame()? {
        WebSocketFrame::Text(t) => Some(serde_json::from_str(&t).unwrap()),
        WebSocketFrame::Binary(_) => None,
    })
    .collect()
}

#[test]
fn non_update_realtime_hints_scope_payloads_per_recipient() {
    let mut srv = SimServer::default();
    for (id, parent) in [("root", None), ("other", None), ("work", Some("other"))] {
        srv.containers.insert(
            id.to_owned(),
            SimServerContainer::test_stub(id, "org-1", parent, NOW),
        );
    }
    srv.register_account("ada", "org-1", &[1], None, &[2])
        .unwrap();
    for (tkt, uid) in [
        ("t-prev", "ada"),
        ("t-dest", "ada"),
        ("t-both", "ada"),
        ("t-bob", "bob"),
    ] {
        srv.ws_tickets.insert(tkt.to_owned(), uid.to_owned());
    }
    let server = Arc::new(Mutex::new(srv));

    let prev_only = connect_ws(&server, "prev-only", "t-prev", &["root"], true);
    let dest_only = connect_ws(&server, "dest-only", "t-dest", &["other"], false);
    let both_roots = connect_ws(&server, "both-roots", "t-both", &["root", "other"], false);
    let bob_direct = connect_ws(&server, "bob-dev", "t-bob", &["work"], false);

    {
        let mut s = server.lock().unwrap();
        s.hint_container_mutation(
            "work",
            "container.move",
            Some("other"),
            Some("root"),
            NOW,
            "laptop",
        );
        s.hint_container_children_changed(&["work".to_owned()], "laptop");
        s.hint_container_path_changed(&["work".to_owned()], "laptop");
        s.hint_document_mutation("doc-1", &["work".to_owned()], "document.link", "laptop");
        s.hint_shared_with_you("ada");
        s.hint_organization_memberships_changed("ada");
        s.hint_organization_read_model_access_revoked("ada", "org-1");
        s.hint_user_key_epoch_changed("ada", 2, &[], &["work".to_owned()]);
    }

    // Recipient covering ONLY previous parent `root` gets downgraded container_children_changed,
    // never learning `work` or `other`, plus org read-model revocation for declared `org-1`.
    assert_eq!(
        drain_ws_json(&prev_only),
        vec![
            json!({ "type": "container_children_changed", "containerIds": ["root"] }),
            json!({ "type": "shared_with_you", "userId": "ada" }),
            json!({ "type": "organization_memberships_changed", "userId": "ada" }),
            json!({ "type": "organization_read_model_access_revoked", "organizationId": "org-1" }),
            json!({ "type": "user_key_epoch_changed", "userId": "ada", "keyEpoch": 2 }),
        ]
    );
    // Recipient covering ONLY new parent `other` sees parentId `other` and NO previousParentId.
    let dest_frames = drain_ws_json(&dest_only);
    assert_eq!(
        dest_frames[0],
        json!({
            "type": "container_mutation_created",
            "containerId": "work",
            "eventType": "container.move",
            "parentId": "other",
            "updatedAt": NOW,
        })
    );
    assert!(
        !dest_frames
            .iter()
            .any(|f| f["type"] == "organization_read_model_access_revoked")
    );
    // Recipient covering BOTH `root` and `other` receives both parentId and previousParentId.
    assert_eq!(
        drain_ws_json(&both_roots)[0],
        json!({
            "type": "container_mutation_created",
            "containerId": "work",
            "eventType": "container.move",
            "parentId": "other",
            "previousParentId": "root",
            "updatedAt": NOW,
        })
    );
    // Bob covers ONLY `work`: receives neither parentId nor previousParentId, gets
    // user_key_epoch_changed because he covers granted container `work`, and no Ada-only hints.
    assert_eq!(
        drain_ws_json(&bob_direct),
        vec![
            json!({
                "type": "container_mutation_created",
                "containerId": "work",
                "eventType": "container.move",
                "updatedAt": NOW,
            }),
            json!({ "type": "container_children_changed", "containerIds": ["work"] }),
            json!({ "type": "container_path_changed", "containerIds": ["work"] }),
            json!({
                "type": "document_mutation_created",
                "containerIds": ["work"],
                "documentId": "doc-1",
                "eventType": "document.link",
            }),
            json!({ "type": "user_key_epoch_changed", "userId": "ada", "keyEpoch": 2 }),
        ]
    );
}
