#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use std::cell::RefCell;
use std::rc::Rc;

use serde_json::{Value, json};
use tearleads_client::ports::{HttpHeader, HttpMethod, HttpResponse};
use tearleads_client::repos::identity_pins::IdentityPinProvenance;
use tearleads_core::pqc::ml_dsa87_keygen;

use crate::sync::SyncError;
use crate::sync::auth::{
    AuthenticateOptions, TwoFactorCredential, authenticate_with_signing_key,
    fetch_and_pin_user_identity,
};
use crate::sync::http::{SessionContext, SyncHttpClient};
use crate::sync_transport_tests::{ScriptedHttp, json_resp};
use crate::test_support::{FixedClock, TempTestDir, TestRng, open_chacha_db};

fn make_session(user_id: &str, token: &str) -> SessionContext {
    SessionContext {
        user_id: user_id.to_owned(),
        token: token.to_owned(),
        issued_at_ms: 50_000,
        login_ws_ticket: None,
    }
}

#[test]
fn get_raw_bytes_refuses_bearer_token_on_cross_origin_urls_and_allows_same_origin() {
    let mut http = ScriptedHttp::new(vec![
        HttpResponse {
            status: 200,
            headers: Vec::new(),
            body: b"same-origin-bytes".to_vec(),
        },
        HttpResponse {
            status: 200,
            headers: Vec::new(),
            body: b"signed-r2-bytes".to_vec(),
        },
    ]);
    let clock = FixedClock(50_000);
    let mut client =
        SyncHttpClient::new("https://api.tearleads.test:8443", &mut http, &clock).unwrap();
    client
        .set_session(make_session("user-1", "secret-tok"))
        .unwrap();

    // Cross-origin authenticated download MUST fail closed without issuing any HTTP request.
    for cross_origin in [
        "https://r2.storage.example/bucket/blob?X-Amz-Signature=abc",
        "HTTPS://EVIL.EXAMPLE/steal",
        "https://api.tearleads.test/wrong-port",
        "http://api.tearleads.test:8443/wrong-scheme",
    ] {
        let err = client.get_raw_bytes(cross_origin, true).unwrap_err();
        assert!(matches!(err, SyncError::Protocol(_)));
    }
    assert_eq!(client.http().seen.len(), 0);

    // Same-origin absolute URL with authenticated = true succeeds and sends Bearer token.
    let same = client
        .get_raw_bytes("https://api.tearleads.test:8443/blobs/b1/bytes", true)
        .unwrap();
    assert_eq!(same.body, b"same-origin-bytes");
    assert!(
        client.http().seen[0]
            .headers
            .iter()
            .any(|h| h.name == "Authorization" && h.value == "Bearer secret-tok")
    );

    // Cross-origin absolute URL with authenticated = false succeeds with NO Authorization header.
    let r2 = client
        .get_raw_bytes("https://r2.storage.example/bucket/blob?sig=1", false)
        .unwrap();
    assert_eq!(r2.body, b"signed-r2-bytes");
    assert!(
        !client.http().seen[1]
            .headers
            .iter()
            .any(|h| h.name.eq_ignore_ascii_case("authorization"))
    );
}

#[test]
fn put_raw_absolute_never_attaches_bearer_token_and_surfaces_http_errors() {
    let mut http = ScriptedHttp::new(vec![
        HttpResponse {
            status: 200,
            headers: vec![HttpHeader {
                name: "ETag".to_owned(),
                value: "\"etag-1\"".to_owned(),
            }],
            body: Vec::new(),
        },
        HttpResponse {
            status: 403,
            headers: Vec::new(),
            body: b"SignatureDoesNotMatch".to_vec(),
        },
    ]);
    let clock = FixedClock(50_000);
    let mut client = SyncHttpClient::new("https://api.tearleads.test", &mut http, &clock).unwrap();
    client
        .set_session(make_session("user-1", "secret-tok"))
        .unwrap();

    let extra = [HttpHeader {
        name: "Content-MD5".to_owned(),
        value: "kAFQmDzST7DWlj99KOF/cg==".to_owned(),
    }];
    let ok = client
        .put_raw_absolute(
            "https://r2.storage.example/part/1?sig=abc",
            &extra,
            b"abc".to_vec(),
        )
        .unwrap();
    assert_eq!(ok.status, 200);
    assert_eq!(client.http().seen[0].method, HttpMethod::Put);
    assert!(
        !client.http().seen[0]
            .headers
            .iter()
            .any(|h| h.name.eq_ignore_ascii_case("authorization"))
    );
    assert!(
        client.http().seen[0]
            .headers
            .iter()
            .any(|h| h.name == "Content-MD5")
    );

    let err = client
        .put_raw_absolute("https://r2.storage.example/part/2?sig=bad", &[], Vec::new())
        .unwrap_err();
    assert!(matches!(err, SyncError::HttpStatus { status: 403, .. }));

    // Non-HTTP(S) / relative URLs must fail closed before reaching HttpPort.
    let seen_before = client.http().seen.len();
    for bad_url in ["file:///etc/passwd", "ftp://r2.example/x", "/relative/path"] {
        assert!(matches!(
            client.put_raw_absolute(bad_url, &[], Vec::new()),
            Err(SyncError::Protocol(_))
        ));
    }
    assert_eq!(client.http().seen.len(), seen_before);
}

#[test]
fn put_json_and_delete_json_send_expected_headers_and_handle_empty_204() {
    let mut http = ScriptedHttp::new(vec![
        json_resp(200, &json!({ "updated": true })),
        HttpResponse {
            status: 204,
            headers: Vec::new(),
            body: Vec::new(),
        },
    ]);
    let clock = FixedClock(50_000);
    let mut client = SyncHttpClient::new("https://api.tearleads.test", &mut http, &clock).unwrap();
    client
        .set_session(make_session("user-1", "tok-pd"))
        .unwrap();

    let put_out = client
        .put_json("/items/1", &json!({ "name": "a" }), true)
        .unwrap();
    assert_eq!(put_out["updated"], Value::Bool(true));
    assert_eq!(client.http().seen[0].method, HttpMethod::Put);
    assert!(
        client.http().seen[0]
            .headers
            .iter()
            .any(|h| h.name == "Content-Type" && h.value == "application/json")
    );
    assert!(
        client.http().seen[0]
            .headers
            .iter()
            .any(|h| h.name == "Authorization" && h.value == "Bearer tok-pd")
    );

    let del_out = client.delete_json("/items/1", true).unwrap();
    assert_eq!(del_out, Value::Null);
    assert_eq!(client.http().seen[1].method, HttpMethod::Delete);
}

#[test]
fn preparation_202_honors_retry_after_backoff_hook_and_single_attempt_handoff() {
    let mut prep_with_retry_after = json_resp(
        202,
        &json!({
            "code": "principal_history_preparation_pending",
            "committed": false,
            "progressToken": "prog-1"
        }),
    );
    prep_with_retry_after.headers.push(HttpHeader {
        name: "Retry-After".to_owned(),
        value: "2".to_owned(),
    });
    let prep_default = json_resp(
        202,
        &json!({
            "code": "principal_history_preparation_pending",
            "committed": false,
            "progressToken": "prog-2"
        }),
    );
    let mut http = ScriptedHttp::new(vec![
        // 1) Without a wait hook set, 202 must NOT tight-loop: returns immediately after 1 attempt!
        prep_with_retry_after.clone(),
        // 2) With a wait hook set, honors Retry-After: 2 (2000ms) then default exponential 500ms.
        prep_with_retry_after.clone(),
        prep_default,
        json_resp(200, &json!({ "ok": true })),
        // 3) max_preparation_attempts(1) with hook hands progressToken + retry_after_ms back.
        prep_with_retry_after,
    ]);
    let clock = FixedClock(10_000);
    let delays = Rc::new(RefCell::new(Vec::new()));
    let delays_cb = Rc::clone(&delays);
    let mut client = SyncHttpClient::new("https://api.tearleads.test", &mut http, &clock).unwrap();

    // No wait hook installed -> single attempt, no server hammering!
    let no_hook_err = client.get_json("/test/prep-no-hook", false).unwrap_err();
    assert!(matches!(
        no_hook_err,
        SyncError::PreparationExhausted {
            attempts: 1,
            progress_token: Some(ref tok),
            retry_after_ms: Some(2_000),
        } if tok == "prog-1"
    ));
    assert_eq!(client.http().seen.len(), 1);

    client.set_preparation_wait_hook(move |ms| delays_cb.borrow_mut().push(ms));
    let ok = client.get_json("/test/prep-backoff", false).unwrap();
    assert_eq!(ok["ok"], Value::Bool(true));

    // Setting max_preparation_attempts(1) hands progressToken + retry_after_ms back immediately.
    client.set_max_preparation_attempts(1);
    let err = client.get_json("/test/prep-handoff", false).unwrap_err();
    assert!(matches!(
        err,
        SyncError::PreparationExhausted {
            attempts: 1,
            progress_token: Some(ref tok),
            retry_after_ms: Some(2_000),
        } if tok == "prog-1"
    ));
    // Attempt 1 honored Retry-After: 2 (2000ms); attempt 2 used exponential default 500ms.
    assert_eq!(*delays.borrow(), vec![2_000, 500]);
}

#[test]
fn authenticate_serializes_2fa_payloads_and_prevents_actor_mismatch_session_leaks() {
    let (pub_key, priv_key) = ml_dsa87_keygen(&[0x44_u8; 32]).unwrap();
    let challenge = "d".repeat(64);
    let mut http = ScriptedHttp::new(vec![
        // 1) TOTP login + trusted device token
        json_resp(200, &json!({ "challenge": challenge })),
        json_resp(
            200,
            &json!({ "authenticated": true, "token": "tok-alice-1", "userId": "user-alice", "twoFactorDeviceToken": "dev-tok-new" }),
        ),
        // 2) Recovery-code renewal for same actor (+ best-effort logout of old tok-alice-1)
        json_resp(200, &json!({ "challenge": challenge })),
        json_resp(
            200,
            &json!({ "authenticated": true, "token": "tok-alice-2", "userId": "user-alice" }),
        ),
        json_resp(200, &json!({ "loggedOut": true })),
        // 3) Unhinted renewal where server returns DIFFERENT actor -> must auto-logout rejected token!
        json_resp(200, &json!({ "challenge": challenge })),
        json_resp(
            200,
            &json!({ "authenticated": true, "token": "tok-leaked-bob", "userId": "user-bob" }),
        ),
        json_resp(200, &json!({ "loggedOut": true })),
    ]);
    let clock = FixedClock(100_000);
    let mut rng = TestRng(7);
    let mut client = SyncHttpClient::new("https://api.tearleads.test", &mut http, &clock).unwrap();

    let mut auth = |client: &mut _, opts: AuthenticateOptions<'_>| {
        authenticate_with_signing_key(client, &mut rng, &pub_key, &priv_key, &opts)
    };

    let res1 = auth(
        &mut client,
        AuthenticateOptions {
            user_id: None,
            two_factor: Some(TwoFactorCredential::TotpCode("123456")),
            remember_device: true,
            two_factor_device_token: Some("dev-tok-old"),
            ..AuthenticateOptions::default()
        },
    )
    .unwrap();
    assert_eq!(res1.two_factor_device_token.as_deref(), Some("dev-tok-new"));
    let verify1: Value = serde_json::from_slice(&client.http().seen[1].body).unwrap();
    assert_eq!(
        verify1["twoFactor"],
        json!({ "code": "123456", "method": "totp", "rememberDevice": true })
    );
    assert_eq!(verify1["twoFactorDeviceToken"], "dev-tok-old");

    // Preflight actor conflict via user_id refuses BEFORE calling /auth/challenge.
    let seen_before = client.http().seen.len();
    let preflight_err = auth(
        &mut client,
        AuthenticateOptions {
            user_id: Some("user-bob"),
            ..AuthenticateOptions::default()
        },
    )
    .unwrap_err();
    assert!(matches!(
        preflight_err,
        SyncError::SessionActorChanged {
            ref expected_user_id,
            ref actual_user_id,
        } if expected_user_id == "user-alice" && actual_user_id == "user-bob"
    ));
    assert_eq!(client.http().seen.len(), seen_before);

    // RecoveryCode renewal for same actor succeeds.
    auth(
        &mut client,
        AuthenticateOptions {
            user_id: Some("user-alice"),
            two_factor: Some(TwoFactorCredential::RecoveryCode("ABCD-1234")),
            single_use_device_token: true,
            ..AuthenticateOptions::default()
        },
    )
    .unwrap();
    let verify2: Value = serde_json::from_slice(&client.http().seen[3].body).unwrap();
    assert_eq!(
        verify2["twoFactor"],
        json!({
            "code": "ABCD-1234",
            "method": "recovery_code",
            "rememberDevice": false,
            "singleUseDeviceToken": true
        })
    );
    assert_logout_sent(&client.http().seen[4], "tok-alice-1");

    // Unhinted renewal that returns user-bob fails AND best-effort revokes tok-leaked-bob.
    let mismatch_err = auth(&mut client, AuthenticateOptions::default()).unwrap_err();
    assert!(matches!(
        mismatch_err,
        SyncError::SessionActorChanged { .. }
    ));
    assert_logout_sent(client.http().seen.last().unwrap(), "tok-leaked-bob");
}

fn assert_logout_sent(req: &tearleads_client::ports::HttpRequest, expected_token: &str) {
    assert_eq!(req.method, HttpMethod::Post);
    assert!(req.url.ends_with("/auth/logout"));
    let expected = format!("Bearer {expected_token}");
    assert!(
        req.headers
            .iter()
            .any(|h| h.name == "Authorization" && h.value == expected)
    );
}

#[test]
fn fetch_and_pin_user_identity_rejects_path_traversal_and_smuggling_ids() {
    let dir = TempTestDir::new("sync-id-path");
    let mut conn = open_chacha_db(&dir, "id-path.db", 0x16);
    let mut http = ScriptedHttp::new(Vec::new());
    let clock = FixedClock(50_000);
    let mut client = SyncHttpClient::new("https://api.tearleads.test", &mut http, &clock).unwrap();
    client.set_session(make_session("user-a", "tok")).unwrap();

    for bad_id in ["", "..", ".", "a/b", "a?x=1", "a#frag", "a%2fb", "a b"] {
        let err = fetch_and_pin_user_identity(
            &mut conn,
            &mut client,
            bad_id,
            IdentityPinProvenance::Observed,
            "2026-06-01T00:00:00.000Z",
        )
        .unwrap_err();
        assert!(matches!(err, SyncError::Protocol(_)));
    }
    assert_eq!(client.http().seen.len(), 0);
}
