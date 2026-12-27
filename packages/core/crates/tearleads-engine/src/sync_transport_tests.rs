#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use std::cell::Cell;
use std::collections::VecDeque;

use serde_json::{Value, json};
use tearleads_client::ports::{
    ClockPort, HttpHeader, HttpMethod, HttpPort, HttpRequest, HttpResponse, PortError,
};
use tearleads_client::repos::RepoError;
use tearleads_client::repos::identity_pins::IdentityPinProvenance;
use tearleads_core::hash::sha256_bytes;
use tearleads_core::keying::base64::{decode_canonical_base64, encode_canonical_base64};
use tearleads_core::pqc::{ml_dsa87_keygen, ml_dsa87_verify, ml_kem1024_keygen};

use crate::sync::SyncError;
use crate::sync::auth::{
    AuthenticateOptions, authenticate_with_signing_key, fetch_and_pin_user_identity, logout_session,
};
use crate::sync::crypto::auth_challenge_signing_bytes;
use crate::sync::hex_lower;
use crate::sync::http::{SessionContext, SyncHttpClient, canonical_auth_origin};
use crate::sync::ws_codec::{
    DocumentMutationHintKind, MAX_WS_KNOWN_CONTAINERS, WsClientDeclaration, WsServerMessage,
    build_events_ws_url, parse_ws_server_message, resolve_ws_ticket,
};
use crate::test_support::{FixedClock, TempTestDir, TestRng, open_chacha_db};

pub(crate) struct ScriptedHttp {
    pub(crate) seen: Vec<HttpRequest>,
    pub(crate) responses: VecDeque<HttpResponse>,
}

impl ScriptedHttp {
    pub(crate) fn new(responses: Vec<HttpResponse>) -> Self {
        Self {
            seen: Vec::new(),
            responses: responses.into(),
        }
    }
}

impl HttpPort for ScriptedHttp {
    fn send(&mut self, request: &HttpRequest) -> Result<HttpResponse, PortError> {
        self.seen.push(request.clone());
        self.responses
            .pop_front()
            .ok_or_else(|| PortError::Io(format!("no scripted HTTP response for {}", request.url)))
    }
}

pub(crate) fn json_resp(status: u16, body: &Value) -> HttpResponse {
    HttpResponse {
        status,
        headers: vec![HttpHeader {
            name: "X-Tearleads-Api-Version".to_owned(),
            value: "7".to_owned(),
        }],
        body: serde_json::to_vec(body).unwrap(),
    }
}

pub(crate) fn authed_client<'a>(
    http: &'a mut ScriptedHttp,
    clock: &'a FixedClock,
) -> SyncHttpClient<'a, ScriptedHttp, FixedClock> {
    let mut client = SyncHttpClient::new("https://api.tearleads.test", http, clock).unwrap();
    client
        .set_session(SessionContext {
            user_id: "user-test".to_owned(),
            token: "tok-test".to_owned(),
            issued_at_ms: clock.0,
            login_ws_ticket: None,
        })
        .unwrap();
    client
}

struct MutableClock(Cell<u64>);
impl MutableClock {
    fn new(ms: u64) -> Self {
        Self(Cell::new(ms))
    }
    fn advance(&self, delta_ms: u64) {
        self.0.set(self.0.get() + delta_ms);
    }
}
impl ClockPort for MutableClock {
    fn now_ms(&self) -> u64 {
        self.0.get()
    }
}

#[test]
fn canonical_auth_origin_normalizes_and_rejects_invalid_inputs() {
    assert_eq!(
        canonical_auth_origin("HTTPS://API.Example.COM:443/some/path").unwrap(),
        "https://api.example.com"
    );
    assert_eq!(
        canonical_auth_origin("http://localhost:80").unwrap(),
        "http://localhost"
    );
    assert_eq!(
        canonical_auth_origin("https://api.example.com:8443").unwrap(),
        "https://api.example.com:8443"
    );
    assert_eq!(
        canonical_auth_origin("http://[::1]:3000").unwrap(),
        "http://[::1]:3000"
    );
    assert!(canonical_auth_origin("ftp://example.com").is_err());
    assert!(canonical_auth_origin("https://user:pass@example.com").is_err());
    assert!(canonical_auth_origin("/relative/path").is_err());
    assert!(canonical_auth_origin("https://example.com:0").is_err());
    assert!(canonical_auth_origin("https://bad%host.example").is_err());
    assert!(canonical_auth_origin("https://bad\\host.example").is_err());
    assert!(canonical_auth_origin("https://..example.com").is_err());
    assert!(canonical_auth_origin("https://[not-ipv6]").is_err());
}

fn assert_402_error(result: &Result<Value, SyncError>) {
    #[cfg(feature = "billing")]
    assert!(matches!(
        result,
        Err(SyncError::PaymentRequired(pay)) if pay.organization_id.as_deref() == Some("org-1")
    ));
    #[cfg(not(feature = "billing"))]
    assert!(matches!(
        result, Err(SyncError::HttpStatus(http)) if http.status == 402));
}

#[test]
fn http_client_handles_202_prep_retry_503_rollback_and_typed_errors() {
    let clock = FixedClock(1_000);
    let mut http = ScriptedHttp::new(vec![
        json_resp(
            202,
            &json!({
                "code": "principal_history_preparation_pending",
                "committed": false,
                "progressToken": "tok-1"
            }),
        ),
        json_resp(200, &json!({ "ok": true })),
        // Ambiguous 503 after 202 (missing committed: false) -> AmbiguousPreparationOutcome
        json_resp(
            202,
            &json!({
                "code": "principal_history_preparation_pending",
                "committed": false,
                "progressToken": "tok-2"
            }),
        ),
        json_resp(503, &json!({ "error": "gateway timeout" })),
        // Authoritative 503 rollback proof after 202 -> HttpStatus with proves_preparation_rollback()
        json_resp(
            202,
            &json!({
                "code": "principal_history_preparation_pending",
                "committed": false,
                "progressToken": "tok-3"
            }),
        ),
        json_resp(
            503,
            &json!({
                "code": "principal_history_preparation_unavailable",
                "committed": false,
                "error": "preparation unavailable"
            }),
        ),
        // 402 payment required
        json_resp(
            402,
            &json!({ "organizationId": "org-1", "error": "billing paused" }),
        ),
        // 403 account suspended
        json_resp(
            403,
            &json!({ "code": "account_suspended", "error": "suspended" }),
        ),
        // 401 two factor required & 429 two_factor_locked with Retry-After
        json_resp(
            401,
            &json!({ "code": "two_factor_required", "error": "enter TOTP" }),
        ),
        HttpResponse {
            status: 429,
            headers: vec![HttpHeader {
                name: "Retry-After".to_owned(),
                value: "60".to_owned(),
            }],
            body: serde_json::to_vec(&json!({ "code": "two_factor_locked", "error": "locked" }))
                .unwrap(),
        },
        // Bare 404 vs typed 404 document_not_found
        json_resp(404, &json!({ "error": "not found" })),
        json_resp(
            404,
            &json!({ "code": "document_not_found", "error": "gone" }),
        ),
    ]);
    let mut client = SyncHttpClient::new("https://api.tearleads.test", &mut http, &clock).unwrap();
    client.set_preparation_wait_hook(|_| {});
    let ok = client.get_json("/test/prep", false).unwrap();
    assert_eq!(ok["ok"], Value::Bool(true));
    assert_eq!(client.last_api_version(), Some(7));

    assert!(matches!(
        client.get_json("/test/ambig", false),
        Err(SyncError::AmbiguousPreparationOutcome(ref inner)) if inner.is_http_status(503)));
    let rollback_err = client.get_json("/test/rollback", false).unwrap_err();
    assert!(rollback_err.proves_preparation_rollback());

    assert_402_error(&client.get_json("/test/402", false));
    assert!(matches!(
        client.get_json("/test/403", false),
        Err(SyncError::AccountSuspended(_))
    ));
    assert!(matches!(
        client.get_json("/test/401", false),
        Err(SyncError::TwoFactorRequired(tf))
            if tf.code == "two_factor_required" && tf.retry_after_ms.is_none()
    ));
    assert!(matches!(
        client.get_json("/test/429", false),
        Err(SyncError::TwoFactorRequired(tf))
            if tf.code == "two_factor_locked" && tf.retry_after_ms == Some(60_000)
    ));

    let bare_404 = client.get_json("/test/bare404", false).unwrap_err();
    assert!(!bare_404.is_not_found_with_code("document_not_found"));
    let typed_404 = client.get_json("/test/typed404", false).unwrap_err();
    assert!(typed_404.is_not_found_with_code("document_not_found"));
}

#[test]
fn authenticate_verifies_ml_dsa_87_enforces_actor_binding_and_handles_ws_tickets() {
    let (pk, sk) = ml_dsa87_keygen(&[0x33_u8; 32]).unwrap();
    let fp = hex_lower(&sha256_bytes(&pk));
    let challenge = "c".repeat(64);
    let mut http = ScriptedHttp::new(vec![
        json_resp(200, &json!({ "challenge": challenge })),
        json_resp(
            200,
            &json!({
                "authenticated": true,
                "token": "tok-alice",
                "wsTicket": "ws-login-1",
                "userId": "user-alice",
                "organizationId": "org-alice",
                "rootContainerId": "ctr-root-alice",
                "isRoot": false
            }),
        ),
        // Second WS ticket call after reuse window -> POST /auth/ws-ticket
        json_resp(200, &json!({ "ticket": "ws+minted/2=" })),
        // Third WS ticket call after clock advances past 30s reuse window -> POST /auth/ws-ticket
        json_resp(200, &json!({ "ticket": "ws-minted-3" })),
        // Logout
        json_resp(200, &json!({ "loggedOut": true })),
    ]);
    let clock = MutableClock::new(100_000);
    let mut rng = TestRng(4);
    let mut client =
        SyncHttpClient::new("https://api.tearleads.test:8443", &mut http, &clock).unwrap();

    let authed = authenticate_with_signing_key(
        &mut client,
        &mut rng,
        &pk,
        &sk,
        &AuthenticateOptions::default(),
    )
    .unwrap();
    assert_eq!(authed.session.user_id, "user-alice");
    assert_eq!(authed.root_container_id.as_deref(), Some("ctr-root-alice"));

    // SessionRetryIdentity: switching actor without logout must fail closed.
    let wrong_actor = SessionContext {
        user_id: "user-bob".to_owned(),
        token: "tok-bob".to_owned(),
        issued_at_ms: 100_001,
        login_ws_ticket: None,
    };
    assert!(matches!(
        client.set_session(wrong_actor),
        Err(SyncError::SessionActorChanged(_))
    ));

    // First WS ticket reuses the login ticket within 30s; second calls POST /auth/ws-ticket
    // and percent-encodes +, /, = in the ticket query param.
    let t1 = resolve_ws_ticket(&mut client).unwrap();
    assert_eq!(t1, "ws-login-1");
    assert_eq!(
        build_events_ws_url(client.api_origin(), &t1).unwrap(),
        "wss://api.tearleads.test:8443/events?ticket=ws-login-1"
    );
    let t2 = resolve_ws_ticket(&mut client).unwrap();
    assert_eq!(t2, "ws+minted/2=");
    assert_eq!(
        build_events_ws_url(client.api_origin(), &t2).unwrap(),
        "wss://api.tearleads.test:8443/events?ticket=ws%2Bminted%2F2%3D"
    );

    // Advancing clock >= 30_000ms past login ticket issuance skips reuse and calls POST /auth/ws-ticket.
    client.session_mut().unwrap().login_ws_ticket = Some(crate::sync::http::LoginWsTicket {
        ticket: "expired-login-ticket".to_owned(),
        issued_at_ms: 100_000,
    });
    clock.advance(30_000);
    let t3 = resolve_ws_ticket(&mut client).unwrap();
    assert_eq!(t3, "ws-minted-3");

    logout_session(&mut client).unwrap();
    assert!(client.session().is_none());

    // Verify the exact ML-DSA-87 signature sent on POST /auth/verify and WS ticket endpoint.
    let verify_req = &http.seen[1];
    assert_eq!(verify_req.method, HttpMethod::Post);
    let verify_json: Value = serde_json::from_slice(&verify_req.body).unwrap();
    let sig_bytes = decode_canonical_base64(verify_json["signature"].as_str().unwrap()).unwrap();
    let expected_msg =
        auth_challenge_signing_bytes("https://api.tearleads.test:8443", &challenge, &fp).unwrap();
    assert!(ml_dsa87_verify(&sig_bytes, &expected_msg, &pk, &[]));
    assert_eq!(http.seen[2].method, HttpMethod::Post);
    assert!(http.seen[2].url.ends_with("/auth/ws-ticket"));
}

#[test]
fn ws_codec_round_trips_declarations_and_server_frames() {
    let decl = WsClientDeclaration::KnownContainers {
        container_ids: vec!["ctr-1".to_owned(), "ctr-2".to_owned()],
        declaration_id: Some("decl-1".to_owned()),
        organization_memberships_revision: None,
    };
    let encoded = decl.to_json_text().unwrap();
    let v: Value = serde_json::from_str(&encoded).unwrap();
    assert_eq!(v["type"], "known_containers");
    assert_eq!(v["declarationId"], "decl-1");

    // Exceeding 256 containerIds must refuse.
    let too_many = WsClientDeclaration::KnownContainers {
        container_ids: (0..=MAX_WS_KNOWN_CONTAINERS)
            .map(|i| format!("c-{i}"))
            .collect(),
        declaration_id: None,
        organization_memberships_revision: None,
    };
    assert!(too_many.to_json_text().is_err());

    // KnownOrganizations declaration encoding & limit checks.
    let org_decl = WsClientDeclaration::KnownOrganizations {
        declaration_id: "org-decl-1".to_owned(),
        organization_ids: vec!["org-1".to_owned()],
        read_model_cursor: None,
    };
    let org_v: Value = serde_json::from_str(&org_decl.to_json_text().unwrap()).unwrap();
    assert_eq!(org_v["type"], "known_organizations");
    assert_eq!(org_v["declarationId"], "org-decl-1");
    assert_eq!(org_v["organizationIds"], json!(["org-1"]));
    assert!(
        WsClientDeclaration::KnownOrganizations {
            declaration_id: "d".to_owned(),
            organization_ids: vec!["o1".to_owned(), "o2".to_owned()],
            read_model_cursor: None,
        }
        .to_json_text()
        .is_err()
    );
    assert!(
        WsClientDeclaration::KnownOrganizations {
            declaration_id: String::new(),
            organization_ids: vec!["o1".to_owned()],
            read_model_cursor: None,
        }
        .to_json_text()
        .is_err()
    );

    // Parse control + invalidation hints.
    assert_eq!(
        parse_ws_server_message(
            r#"{"type":"known_containers_ack","containerIds":["c1"],"declarationId":"d1"}"#
        )
        .unwrap(),
        WsServerMessage::KnownContainersAck {
            container_ids: vec!["c1".to_owned()],
            declaration_id: "d1".to_owned(),
            organization_memberships_revision: None,
        }
    );
    assert_eq!(
        parse_ws_server_message(
            r#"{"type":"document_mutation_created","containerIds":["c1"],"documentId":"doc1","eventType":"document.purge"}"#
        )
        .unwrap(),
        WsServerMessage::DocumentMutationCreated {
            container_ids: vec!["c1".to_owned()],
            document_id: "doc1".to_owned(),
            event_type: DocumentMutationHintKind::Purge,
        }
    );
    assert_eq!(
        parse_ws_server_message(r#"{"type":"resync_required","containerIds":["c1"]}"#).unwrap(),
        WsServerMessage::ResyncRequired {
            container_ids: vec!["c1".to_owned()],
        }
    );
    assert!(parse_ws_server_message(r#"{"type":"unknown_type"}"#).is_err());
}

#[test]
fn fetch_and_pin_user_identity_pins_and_refuses_key_equivocation() {
    let dir = TempTestDir::new("sync-id-pin");
    let mut conn = open_chacha_db(&dir, "id.db", 0x15);
    let (sign_pk1, _) = ml_dsa87_keygen(&[0x01_u8; 32]).unwrap();
    let (kem_pk1, _) = ml_kem1024_keygen(&[0x02_u8; 64]).unwrap();
    let (sign_pk2, _) = ml_dsa87_keygen(&[0x03_u8; 32]).unwrap();

    let mut http = ScriptedHttp::new(vec![
        json_resp(
            200,
            &json!({
                "userId": "user-bob",
                "signingPublicKey": encode_canonical_base64(&sign_pk1),
                "signingKeyFingerprint": hex_lower(&sha256_bytes(&sign_pk1)),
                "encapsulationPublicKey": encode_canonical_base64(&kem_pk1),
                "encapsulationKeyFingerprint": hex_lower(&sha256_bytes(&kem_pk1)),
            }),
        ),
        // Same keys -> upgrade provenance Observed -> SelfPin
        json_resp(
            200,
            &json!({
                "userId": "user-bob",
                "signingPublicKey": encode_canonical_base64(&sign_pk1),
                "signingKeyFingerprint": hex_lower(&sha256_bytes(&sign_pk1)),
                "encapsulationPublicKey": encode_canonical_base64(&kem_pk1),
                "encapsulationKeyFingerprint": hex_lower(&sha256_bytes(&kem_pk1)),
            }),
        ),
        // Dishonest server swaps Bob's signing key -> EquivocationDetected!
        json_resp(
            200,
            &json!({
                "userId": "user-bob",
                "signingPublicKey": encode_canonical_base64(&sign_pk2),
                "signingKeyFingerprint": hex_lower(&sha256_bytes(&sign_pk2)),
                "encapsulationPublicKey": encode_canonical_base64(&kem_pk1),
                "encapsulationKeyFingerprint": hex_lower(&sha256_bytes(&kem_pk1)),
            }),
        ),
    ]);
    let clock = FixedClock(50_000);
    let mut client = SyncHttpClient::new("https://api.tearleads.test", &mut http, &clock).unwrap();
    client
        .set_session(SessionContext {
            user_id: "user-alice".to_owned(),
            token: "tok".to_owned(),
            issued_at_ms: 50_000,
            login_ws_ticket: None,
        })
        .unwrap();

    let p1 = fetch_and_pin_user_identity(
        &mut conn,
        &mut client,
        "user-bob",
        IdentityPinProvenance::Observed,
        "2026-06-01T00:00:00.000Z",
    )
    .unwrap();
    assert_eq!(p1.provenance, IdentityPinProvenance::Observed);

    let p2 = fetch_and_pin_user_identity(
        &mut conn,
        &mut client,
        "user-bob",
        IdentityPinProvenance::SelfPin,
        "2026-06-02T00:00:00.000Z",
    )
    .unwrap();
    assert_eq!(p2.provenance, IdentityPinProvenance::SelfPin);
    assert_eq!(p2.first_seen_at, "2026-06-01T00:00:00.000Z");

    let err = fetch_and_pin_user_identity(
        &mut conn,
        &mut client,
        "user-bob",
        IdentityPinProvenance::Observed,
        "2026-06-03T00:00:00.000Z",
    )
    .unwrap_err();
    assert!(matches!(
        err,
        SyncError::Repo(RepoError::EquivocationDetected(_))
    ));
}
