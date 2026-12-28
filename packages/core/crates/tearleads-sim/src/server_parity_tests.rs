//! Server-side API parity tests for ML-DSA-87 auth challenge verification,
//! `WriteHeader` signatures/hashes/epochs, and container/key access checks.

#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use std::sync::{Arc, Mutex};

use serde_json::{Value, json};
use tearleads_client::ports::{HttpHeader, HttpMethod, HttpPort as _, HttpRequest};
use tearleads_core::keying::base64::{decode_canonical_base64, encode_canonical_base64};
use tearleads_engine::sync::crypto::sign_auth_challenge;

use crate::device_crypto::DeviceIdentityKeys;
use crate::rng::{SimClock, SimRng};
use crate::server_http::{SIM_API_ORIGIN, SimHttpPort};
use crate::server_types::SimServer;
use crate::{SIM_CONTAINER_ID, SIM_DOC_ID, SimAction, SimCluster, SimError};

pub(crate) fn send_json(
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
    let verify = |http: &mut SimHttpPort, fp: &str, sig: &str| {
        send_json(
            http,
            "/auth/verify",
            None,
            &json!({ "fingerprint": fp, "signature": sig }),
        )
    };

    // 1. Valid challenge + ML-DSA-87 signature succeeds.
    let valid_sig = sign_challenge(&mut http, &alice, &mut rng)?;
    let (status, verified) = verify(&mut http, &alice.signing_fingerprint, &valid_sig);
    assert_eq!(
        (status, &verified["authenticated"], &verified["userId"]),
        (200, &json!(true), &json!("user-alice"))
    );

    // 2. Replaying the consumed challenge fails with plain 401 (no code).
    let (status, replay) = verify(&mut http, &alice.signing_fingerprint, &valid_sig);
    assert_eq!(
        (status, &replay["authenticated"], replay.get("code")),
        (401, &json!(false), None)
    );

    // 3. Bit-flipped ML-DSA-87 signature fails with plain 401 (no code).
    let sig2 = sign_challenge(&mut http, &alice, &mut rng)?;
    let bad_sig = flip_first_base64_byte(&sig2);
    let (status, tampered) = verify(&mut http, &alice.signing_fingerprint, &bad_sig);
    assert_eq!(
        (status, &tampered["authenticated"], tampered.get("code")),
        (401, &json!(false), None)
    );

    // 4. Unregistered signing key returns 404 (matching routes/auth/verify.ts).
    let mallory_sig = sign_challenge(&mut http, &mallory, &mut rng)?;
    let unknown_expected = (
        404,
        json!({ "authenticated": false, "error": "Unknown fingerprint" }),
    );
    assert_eq!(
        verify(&mut http, &mallory.signing_fingerprint, &mallory_sig),
        unknown_expected
    );

    // 5. Revoking Alice's key immediately returns 404 Unknown fingerprint.
    server
        .lock()
        .unwrap()
        .revoke_signing_key(&alice.signing_fingerprint);
    let sig4 = sign_challenge(&mut http, &alice, &mut rng)?;
    assert_eq!(
        verify(&mut http, &alice.signing_fingerprint, &sig4),
        unknown_expected
    );
    assert_eq!(server.lock().unwrap().audit.auth_signature_rejections, 4);
    Ok(())
}

struct SeededWrite {
    cluster: SimCluster,
    http: SimHttpPort,
    sync_path: String,
    update: Value,
    dev0_token: String,
    dev1_token: String,
    dev0_fp: String,
}

fn seed_genuine_write(seed: u64) -> Result<SeededWrite, SimError> {
    let mut cluster = SimCluster::new(seed, 2)?;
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
    let (update, dev0_token, dev1_token, dev0_fp) = {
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
        let fp = upd["writeHeader"]["writerKeyFingerprint"]
            .as_str()
            .unwrap()
            .to_owned();
        (upd, tok_for("user-sim-1"), tok_for("user-sim-2"), fp)
    };
    let http = SimHttpPort::new(
        "dev-sim-1".to_owned(),
        Arc::clone(&cluster.server),
        SimClock::new_root(100),
    );
    Ok(SeededWrite {
        cluster,
        http,
        sync_path: format!("/documents/{SIM_DOC_ID}/sync"),
        update,
        dev0_token,
        dev1_token,
        dev0_fp,
    })
}

#[test]
fn document_sync_rejects_tampered_headers_payloads_and_epochs() -> Result<(), SimError> {
    let mut seeded = seed_genuine_write(0x5E1F_0002)?;

    let mut bad_sig = seeded.update.clone();
    bad_sig["writeHeader"]["signature"] = Value::String(flip_first_base64_byte(
        bad_sig["writeHeader"]["signature"].as_str().unwrap(),
    ));
    let mut bad_ct = seeded.update.clone();
    bad_ct["encryptedData"] = json!("{\"tampered\":true}");
    let mut missing_ct = seeded.update.clone();
    missing_ct.as_object_mut().unwrap().remove("encryptedData");
    let mut bad_meta = seeded.update.clone();
    bad_meta["plaintextHash"] = json!("0".repeat(64));

    for (tok, body) in [
        (&seeded.dev0_token, json!({ "outgoingUpdates": [bad_sig] })),
        (&seeded.dev0_token, json!({ "outgoingUpdates": [bad_ct] })),
        (
            &seeded.dev0_token,
            json!({ "outgoingUpdates": [missing_ct] }),
        ),
        (&seeded.dev0_token, json!({ "outgoingUpdates": [bad_meta] })),
        (
            &seeded.dev0_token,
            json!({ "contentKeyEpoch": 2, "outgoingUpdates": [seeded.update] }),
        ),
        (
            &seeded.dev1_token,
            json!({ "outgoingUpdates": [seeded.update] }),
        ),
    ] {
        assert_eq!(
            send_json(&mut seeded.http, &seeded.sync_path, Some(tok), &body).0,
            400
        );
    }

    let srv = seeded.cluster.server.lock().unwrap();
    assert_eq!(srv.documents[SIM_DOC_ID].updates.len(), 1);
    assert_eq!(srv.audit.write_header_rejections, 6);
    Ok(())
}

#[test]
fn document_sync_returns_403_for_revoked_writer_key_or_container_grant() -> Result<(), SimError> {
    let mut seeded = seed_genuine_write(0x5E1F_0003)?;
    let body = json!({ "outgoingUpdates": [seeded.update] });

    // 1. Revoked container write grant with an active key -> 403 from container access guard.
    seeded
        .cluster
        .server
        .lock()
        .unwrap()
        .revoke_container_write(SIM_CONTAINER_ID, "user-sim-1");
    let (status, resp) = send_json(
        &mut seeded.http,
        &seeded.sync_path,
        Some(&seeded.dev0_token),
        &body,
    );
    assert_eq!(
        (status, resp["code"].as_str(), resp["error"].as_str()),
        (
            403,
            Some("forbidden"),
            Some("user lacks write access to document")
        )
    );

    // Restoring the grant makes the identical idempotent retry pass (proving only the grant blocked it).
    seeded
        .cluster
        .server
        .lock()
        .unwrap()
        .grant_container_write(SIM_CONTAINER_ID, "user-sim-1");
    assert_eq!(
        send_json(
            &mut seeded.http,
            &seeded.sync_path,
            Some(&seeded.dev0_token),
            &body,
        )
        .0,
        200
    );

    // 2. Revoked writer signing key with an active grant -> 403 Forbidden (signerPublicKey.ts:218).
    seeded
        .cluster
        .server
        .lock()
        .unwrap()
        .revoke_signing_key(&seeded.dev0_fp);
    let (status, resp) = send_json(
        &mut seeded.http,
        &seeded.sync_path,
        Some(&seeded.dev0_token),
        &body,
    );
    assert_eq!(
        (status, resp["code"].as_str(), resp["error"].as_str()),
        (403, Some("forbidden"), Some("Forbidden"))
    );

    let srv = seeded.cluster.server.lock().unwrap();
    assert_eq!(srv.documents[SIM_DOC_ID].updates.len(), 1);
    assert_eq!(srv.audit.write_access_denials, 1);
    assert_eq!(srv.audit.write_header_rejections, 1);
    Ok(())
}
