//! Server-side API parity tests for ML-DSA-87 auth challenge verification,
//! `WriteHeader` & container-access verification, replica lag (`minLsn`),
//! session expiry (`401 session_refresh_required`), and non-update realtime hints.

#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use std::sync::{Arc, Mutex};

use serde_json::{Value, json};
use tearleads_client::ports::{
    HttpHeader, HttpMethod, HttpPort as _, HttpRequest, WebSocketFrame, WebSocketPort as _,
};
use tearleads_core::keying::base64::{decode_canonical_base64, encode_canonical_base64};
use tearleads_engine::sync::crypto::sign_auth_challenge;

use crate::device_crypto::DeviceIdentityKeys;
use crate::rng::{SimClock, SimRng};
use crate::server_http::{SIM_API_ORIGIN, SimHttpPort};
use crate::server_types::{SimServer, SimServerContainer, SimServerDocument};
use crate::server_verify::parse_wal_lsn;
use crate::server_ws::SimWebSocketPort;
use crate::{SIM_CONTAINER_ID, SIM_DOC_ID, SimAction, SimCluster, SimError};

const NOW: &str = "2026-04-01T00:00:00.000Z";

fn send_json(
    http: &mut SimHttpPort,
    path: &str,
    bearer: Option<&str>,
    body: &Value,
) -> (u16, Value) {
    let headers = bearer
        .map(|tok| {
            vec![HttpHeader {
                name: "Authorization".to_owned(),
                value: format!("Bearer {tok}"),
            }]
        })
        .unwrap_or_default();
    let resp = http
        .send(&HttpRequest {
            method: HttpMethod::Post,
            url: format!("{SIM_API_ORIGIN}{path}"),
            headers,
            body: body.to_string().into_bytes(),
        })
        .unwrap();
    (resp.status, serde_json::from_slice(&resp.body).unwrap())
}

fn flip_first_base64_byte(b64: &str) -> String {
    let mut raw = decode_canonical_base64(b64).expect("canonical base64");
    raw[0] ^= 0xff;
    encode_canonical_base64(&raw)
}

fn sim_container(id: &str, org_id: &str, parent_id: Option<&str>) -> SimServerContainer {
    SimServerContainer::test_stub(id, org_id, parent_id, NOW)
}

fn sim_document(id: &str, org_id: &str, container_id: &str) -> SimServerDocument {
    SimServerDocument::test_stub(id, org_id, container_id, NOW)
}

fn sign_challenge(
    http: &mut SimHttpPort,
    id: &DeviceIdentityKeys,
    rng: &mut SimRng,
) -> Result<String, SimError> {
    let (status, body) = send_json(
        http,
        "/auth/challenge",
        None,
        &json!({ "fingerprint": id.signing_fingerprint }),
    );
    assert_eq!(status, 200);
    let challenge = body["challenge"].as_str().unwrap();
    Ok(sign_auth_challenge(
        SIM_API_ORIGIN,
        challenge,
        &id.signing_fingerprint,
        &id.signing_secret_key,
        rng,
    )?)
}

#[test]
fn auth_verify_enforces_real_ml_dsa87_challenge_and_rejects_tampering() -> Result<(), SimError> {
    let mut rng = SimRng::new(0x5E1F_0001);
    let alice =
        DeviceIdentityKeys::generate(&mut rng, "user-alice".to_owned(), "dev-a".to_owned())?;
    let mallory =
        DeviceIdentityKeys::generate(&mut rng, "user-mallory".to_owned(), "dev-m".to_owned())?;

    let server = Arc::new(Mutex::new(SimServer::default()));
    let _ = server
        .lock()
        .unwrap()
        .register_signing_key(&alice.user_id, &alice.signing_public_key);
    let mut http = SimHttpPort::new(
        "dev-a".to_owned(),
        Arc::clone(&server),
        SimClock::new_root(10),
    );

    // 1. Valid challenge + ML-DSA-87 signature succeeds.
    let valid_sig = sign_challenge(&mut http, &alice, &mut rng)?;
    let verify = |http: &mut SimHttpPort, fp: &str, sig: &str| {
        send_json(
            http,
            "/auth/verify",
            None,
            &json!({ "fingerprint": fp, "signature": sig }),
        )
    };
    let (status, verified) = verify(&mut http, &alice.signing_fingerprint, &valid_sig);
    assert_eq!(
        (status, &verified["authenticated"], &verified["userId"]),
        (200, &json!(true), &json!("user-alice"))
    );

    // 2. Replaying the consumed challenge fails with 401 invalid_challenge.
    let (status, replay) = verify(&mut http, &alice.signing_fingerprint, &valid_sig);
    assert_eq!(
        (status, replay["code"].as_str()),
        (401, Some("invalid_challenge"))
    );

    // 3. Bit-flipped ML-DSA-87 signature fails with 401 invalid_signature.
    let sig2 = sign_challenge(&mut http, &alice, &mut rng)?;
    let bad_sig = flip_first_base64_byte(&sig2);
    let (status, tampered) = verify(&mut http, &alice.signing_fingerprint, &bad_sig);
    assert_eq!(
        (status, tampered["code"].as_str()),
        (401, Some("invalid_signature"))
    );

    // 4. Unregistered signing key fails with 401 invalid_credentials.
    let mallory_sig = sign_challenge(&mut http, &mallory, &mut rng)?;
    let (status, unknown) = verify(&mut http, &mallory.signing_fingerprint, &mallory_sig);
    assert_eq!(
        (status, unknown["code"].as_str()),
        (401, Some("invalid_credentials"))
    );

    // 5. Revoking Alice's key immediately rejects fresh signatures.
    server
        .lock()
        .unwrap()
        .revoke_signing_key(&alice.signing_fingerprint);
    let sig4 = sign_challenge(&mut http, &alice, &mut rng)?;
    let (status, revoked) = verify(&mut http, &alice.signing_fingerprint, &sig4);
    assert_eq!(
        (status, revoked["code"].as_str()),
        (401, Some("invalid_credentials"))
    );
    assert_eq!(server.lock().unwrap().audit.auth_signature_rejections, 4);
    Ok(())
}

#[test]
fn document_sync_enforces_write_header_signatures_hashes_and_access() -> Result<(), SimError> {
    let mut cluster = SimCluster::new(0x5E1F_0002, 2)?;
    cluster.bootstrap_all()?;
    for action in [
        SimAction::EditDocument {
            dev_idx: 0,
            doc_id: SIM_DOC_ID.to_owned(),
            token: "genuine-write".to_owned(),
        },
        SimAction::StepDevice { dev_idx: 0 },
    ] {
        cluster.apply_action(action)?;
    }

    let (genuine_update, dev0_token, dev1_token) = {
        let srv = cluster.server.lock().unwrap();
        assert_eq!(srv.documents[SIM_DOC_ID].updates.len(), 1);
        let upd = srv.documents[SIM_DOC_ID].updates[0].wire_json.clone();
        let tok_for = |uid: &str| {
            srv.sessions
                .iter()
                .find(|&(_, owner)| owner == uid)
                .map(|(tok, _)| tok.clone())
                .unwrap()
        };
        (upd, tok_for("user-sim-1"), tok_for("user-sim-2"))
    };
    let mut http = SimHttpPort::new(
        "dev-sim-1".to_owned(),
        Arc::clone(&cluster.server),
        SimClock::new_root(100),
    );
    let sync_path = format!("/documents/{SIM_DOC_ID}/sync");
    let push = |http: &mut SimHttpPort, tok: &str, upd: &Value| {
        send_json(
            http,
            &sync_path,
            Some(tok),
            &json!({ "outgoingUpdates": [upd] }),
        )
    };

    // 1. Tampered ML-DSA-87 WriteHeader signature -> 400 invalid_write_header.
    let mut bad_sig = genuine_update.clone();
    bad_sig["writeHeader"]["signature"] = Value::String(flip_first_base64_byte(
        bad_sig["writeHeader"]["signature"].as_str().unwrap(),
    ));
    assert_eq!(push(&mut http, &dev0_token, &bad_sig).0, 400);

    // 2. Tampered encryptedData (ciphertextHash mismatch) -> 400 invalid_write_header.
    let mut bad_ct = genuine_update.clone();
    bad_ct["encryptedData"] = json!("{\"tampered\":true}");
    assert_eq!(push(&mut http, &dev0_token, &bad_ct).0, 400);

    // 3. Tampered plaintextHash (metadataHash mismatch) -> 400 invalid_write_header.
    let mut bad_meta = genuine_update.clone();
    bad_meta["plaintextHash"] = json!("0".repeat(64));
    assert_eq!(push(&mut http, &dev0_token, &bad_meta).0, 400);

    // 4. Session user != WriteHeader writerUserId -> 400 invalid_write_header.
    assert_eq!(push(&mut http, &dev1_token, &genuine_update).0, 400);

    // 5. Revoked container write grant -> 403 forbidden.
    cluster
        .server
        .lock()
        .unwrap()
        .revoke_container_write(SIM_CONTAINER_ID, "user-sim-1");
    let (status, resp) = push(&mut http, &dev0_token, &genuine_update);
    assert_eq!((status, resp["code"].as_str()), (403, Some("forbidden")));

    let srv = cluster.server.lock().unwrap();
    assert_eq!(srv.documents[SIM_DOC_ID].updates.len(), 1);
    assert_eq!(srv.audit.write_header_rejections, 5);
    Ok(())
}

#[test]
fn replica_lag_min_lsn_rolls_back_sync_and_defers_batch_pulls() {
    assert_eq!(parse_wal_lsn("0/10"), Some(0x10));
    assert_eq!(parse_wal_lsn("1/0000000A"), Some((1_u64 << 32) | 0x0A));
    assert_eq!(parse_wal_lsn("not-an-lsn"), None);
    assert_eq!(parse_wal_lsn("0/"), None);

    let mut srv = SimServer::default();
    srv.sessions.insert("tok".to_owned(), "ada".to_owned());
    srv.containers
        .insert("root".to_owned(), sim_container("root", "org", None));
    for doc_id in ["doc-a", "doc-b"] {
        srv.documents
            .insert(doc_id.to_owned(), sim_document(doc_id, "org", "root"));
    }
    srv.next_seq = 10;
    let server = Arc::new(Mutex::new(srv));
    let mut http = SimHttpPort::new(
        "laptop".to_owned(),
        Arc::clone(&server),
        SimClock::new_root(0),
    );

    // 1. Malformed minLsn returns 400 without consuming lag counters.
    let (status, bad) = send_json(
        &mut http,
        "/documents/doc-a/sync",
        Some("tok"),
        &json!({ "minLsn": "not-an-lsn" }),
    );
    assert_eq!(
        (status, bad["code"].as_str()),
        (400, Some("invalid_request"))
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
    assert_eq!(status, 503);
    assert_eq!(
        resp["error"],
        "Requested minimum commit LSN has not been reached"
    );
    assert!(server.lock().unwrap().documents["doc-a"].updates.is_empty());

    // 3. Satisfied minLsn succeeds and commits.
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

    // 4. Batched pulls/query defers lagging items when mixed, and returns 503 if all lag.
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

    let (status, all_lag) = send_json(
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
    assert_eq!(status, 503);
    assert_eq!(
        all_lag["error"],
        "Requested minimum commit LSN has not been reached"
    );
    assert!(server.lock().unwrap().audit.min_lsn_rejections >= 4);
}

#[test]
fn non_update_realtime_hints_route_to_covered_peers_and_users() {
    let mut srv = SimServer::default();
    for (id, parent) in [
        ("root", None),
        ("work", Some("root")),
        ("other", Some("root")),
    ] {
        srv.containers
            .insert(id.to_owned(), sim_container(id, "org-1", parent));
    }
    srv.register_account("ada", "org-1", &[1], &[2]);
    for (tkt, uid) in [("t-phone", "ada"), ("t-tab", "ada"), ("t-bob", "bob")] {
        srv.ws_tickets.insert(tkt.to_owned(), uid.to_owned());
    }
    let server = Arc::new(Mutex::new(srv));

    let connect = |dev: &str, ticket: &str, folders: &[&str]| {
        let mut ws = SimWebSocketPort::new(dev.to_owned(), Arc::clone(&server));
        ws.connect(&format!("wss://sim?ticket={ticket}")).unwrap();
        assert!(ws.complete_handshake());
        let decl = json!({
            "type": "known_containers",
            "declarationId": format!("d-{dev}"),
            "containerIds": folders,
        });
        ws.send(WebSocketFrame::Text(decl.to_string())).unwrap();
        let _ = ws.pop_next_server_frame().expect("ack");
        ws
    };
    let phone = connect("phone", "t-phone", &["root"]);
    let tablet = connect("tablet", "t-tab", &["other"]);
    let bob = connect("bob-dev", "t-bob", &["work"]);

    let drain_types = |ws: &SimWebSocketPort| -> Vec<String> {
        std::iter::from_fn(|| match ws.pop_next_server_frame()? {
            WebSocketFrame::Text(t) => {
                let val: Value = serde_json::from_str(&t).unwrap();
                Some(val["type"].as_str().unwrap().to_owned())
            }
            WebSocketFrame::Binary(_) => None,
        })
        .collect()
    };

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
        s.hint_user_key_epoch_changed("ada", 2);
    }

    assert_eq!(
        drain_types(&phone),
        vec![
            "container_mutation_created",
            "container_children_changed",
            "container_path_changed",
            "document_mutation_created",
            "shared_with_you",
            "organization_memberships_changed",
            "user_key_epoch_changed",
        ]
    );
    assert_eq!(
        drain_types(&tablet),
        vec![
            "container_mutation_created",
            "shared_with_you",
            "organization_memberships_changed",
            "user_key_epoch_changed",
        ]
    );
    assert_eq!(
        drain_types(&bob),
        vec![
            "container_mutation_created",
            "container_children_changed",
            "container_path_changed",
            "document_mutation_created",
        ]
    );
}
