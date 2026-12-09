#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use serde_json::{Value, json};
use tearleads_client::repos::RepoError;
use tearleads_client::repos::identity_pins::{
    IdentityPinProvenance, TrustedUserIdentityPin, upsert_trusted_user_identity_pin,
};
use tearleads_core::hash::sha256_bytes;
use tearleads_core::keying::base64::encode_canonical_base64;
use tearleads_core::keying::{KeyingRefusalKind, KeyingVerificationCode};
use tearleads_core::pqc::ml_dsa87_keygen;

use crate::blobs::PureRustBulkCrypto;
use crate::sync::device_chain::{
    MAX_DEVICE_CHAIN_PAGES, SyncUserDeviceChainParams, USER_DEVICE_CHAIN_PAGE_LIMIT,
    fetch_and_open_user_device_keys, sync_user_device_chain,
};
use crate::sync::http::SyncHttpClient;
use crate::sync::{SyncError, hex_lower};
use crate::sync_device_chain_tests::{build_device_chain_fixture, make_session};
use crate::sync_transport_tests::{ScriptedHttp, json_resp};
use crate::test_support::{FixedClock, TempTestDir, open_chacha_db};

#[test]
fn device_chain_handles_multipage_fetch_server_head_mismatch_and_equivocation() {
    let fx = build_device_chain_fixture();
    let dir = TempTestDir::new("sync-dc-sec");
    let mut conn = open_chacha_db(&dir, "dc-sec.db", 0x1b);
    let mut http = ScriptedHttp::new(vec![
        // 1) Page 1 returns link 1 with head.version=2 (still < 2), triggering page 2 with afterVersion=1.
        //    Wait: since links.len() (1) < PAGE_LIMIT (64), we test explicit continuation via starting_chain.
        json_resp(
            200,
            &json!({
                "head": { "userId": fx.user_id, "version": 1, "stateHash": fx.hash1 },
                "links": [fx.link1]
            }),
        ),
        // 2) Incremental advance from starting_chain (v1 -> v2) sends ?afterVersion=1
        json_resp(
            200,
            &json!({
                "head": { "userId": fx.user_id, "version": 2, "stateHash": fx.hash2 },
                "links": [fx.link2]
            }),
        ),
        // 3) Server head version disagrees with verified chain version (claims 99 while links reach 2)
        json_resp(
            200,
            &json!({
                "head": { "userId": fx.user_id, "version": 99, "stateHash": fx.hash2 },
                "links": [fx.link1, fx.link2]
            }),
        ),
        // 4) Server head stateHash disagrees with verified chain hash
        json_resp(
            200,
            &json!({
                "head": { "userId": fx.user_id, "version": 2, "stateHash": "0".repeat(64) },
                "links": [fx.link1, fx.link2]
            }),
        ),
        // 5) Same-version equivocation: validly signed alternate v2 with different stateHash
        json_resp(
            200,
            &json!({
                "head": { "userId": fx.user_id, "version": 2, "stateHash": fx.alt_hash2 },
                "links": [fx.link1, fx.alt_link2]
            }),
        ),
    ]);
    let clock = FixedClock(100_000);
    let mut client = SyncHttpClient::new("https://api.tearleads.test", &mut http, &clock).unwrap();
    client.set_session(make_session(fx.user_id)).unwrap();

    let sync_from = |conn: &mut _, client: &mut _, start, ts: &str| {
        sync_user_device_chain(
            conn,
            client,
            SyncUserDeviceChainParams {
                user_id: fx.user_id,
                root_signing_public_key: &fx.root_sign_pk,
                root_recovery_public_key: &fx.root_rec_pk,
                starting_chain: start,
                now_iso: ts,
            },
        )
    };

    let s1 = sync_from(&mut conn, &mut client, None, "2026-06-01T00:00:00.000Z").unwrap();
    assert_eq!(s1.checkpoint.version, 1);

    let s2 = sync_from(
        &mut conn,
        &mut client,
        Some(s1.chain),
        "2026-06-02T00:00:00.000Z",
    )
    .unwrap();
    assert_eq!(s2.checkpoint.version, 2);
    assert!(client.http().seen[1].url.contains("?afterVersion=1"));

    // Server head.version mismatch must refuse.
    let ver_err = sync_from(&mut conn, &mut client, None, "2026-06-03T00:00:00.000Z").unwrap_err();
    assert!(matches!(ver_err, SyncError::Protocol(_)));

    // Server head.stateHash mismatch must refuse.
    let hash_err = sync_from(&mut conn, &mut client, None, "2026-06-03T00:00:00.000Z").unwrap_err();
    assert!(matches!(hash_err, SyncError::Protocol(_)));

    // Same-version equivocation (different valid signed v2) must refuse with EquivocationDetected.
    let eq_err = sync_from(&mut conn, &mut client, None, "2026-06-03T00:00:00.000Z").unwrap_err();
    assert!(matches!(
        eq_err,
        SyncError::Repo(RepoError::EquivocationDetected { .. })
    ));
}

#[test]
fn device_chain_refuses_pagination_overflow_and_root_pin_conflict() {
    let fx = build_device_chain_fixture();
    let dir = TempTestDir::new("sync-dc-overflow");
    let mut conn = open_chacha_db(&dir, "dc-ov.db", 0x1c);

    // 1) Pagination overflow: 256 full pages of 64 strictly-increasing stub links without reaching head.
    let mut overflow_pages = Vec::with_capacity(MAX_DEVICE_CHAIN_PAGES);
    let mut ver = 1_u64;
    for _ in 0..MAX_DEVICE_CHAIN_PAGES {
        let mut links = Vec::with_capacity(USER_DEVICE_CHAIN_PAGE_LIMIT);
        for _ in 0..USER_DEVICE_CHAIN_PAGE_LIMIT {
            links.push(json!({ "state": { "version": ver } }));
            ver += 1;
        }
        overflow_pages.push(json_resp(200, &json!({ "links": links })));
    }
    let mut http = ScriptedHttp::new(overflow_pages);
    let clock = FixedClock(100_000);
    let mut client = SyncHttpClient::new("https://api.tearleads.test", &mut http, &clock).unwrap();
    client.set_session(make_session(fx.user_id)).unwrap();

    let ov_err = sync_user_device_chain(
        &mut conn,
        &mut client,
        SyncUserDeviceChainParams {
            user_id: fx.user_id,
            root_signing_public_key: &fx.root_sign_pk,
            root_recovery_public_key: &fx.root_rec_pk,
            starting_chain: None,
            now_iso: "2026-06-03T00:00:00.000Z",
        },
    )
    .unwrap_err();
    assert!(matches!(ov_err, SyncError::Protocol(ref msg) if msg.contains("maximum")));
    assert_eq!(client.http().seen.len(), MAX_DEVICE_CHAIN_PAGES);

    // 2) Root identity pin conflict: pin user_id to root A, then attempt sync with root B.
    upsert_trusted_user_identity_pin(
        &mut conn,
        &TrustedUserIdentityPin {
            identity_trust_domain: "https://api.tearleads.test".to_owned(),
            user_id: fx.user_id.to_owned(),
            format_version: 1,
            signing_suite: "ML-DSA-87".to_owned(),
            signing_public_key: encode_canonical_base64(&fx.root_sign_pk),
            signing_key_fingerprint: hex_lower(&sha256_bytes(&fx.root_sign_pk)),
            encapsulation_suite: "ML-KEM-1024".to_owned(),
            encapsulation_public_key: encode_canonical_base64(&fx.root_rec_pk),
            encapsulation_key_fingerprint: hex_lower(&sha256_bytes(&fx.root_rec_pk)),
            first_seen_at: "2026-06-01T00:00:00.000Z".to_owned(),
            provenance: IdentityPinProvenance::SelfPin,
        },
    )
    .unwrap();
    let (other_root_pub, _) = ml_dsa87_keygen(&[0x99_u8; 32]).unwrap();
    let pin_err = sync_user_device_chain(
        &mut conn,
        &mut client,
        SyncUserDeviceChainParams {
            user_id: fx.user_id,
            root_signing_public_key: &other_root_pub,
            root_recovery_public_key: &fx.root_rec_pk,
            starting_chain: None,
            now_iso: "2026-06-03T00:00:00.000Z",
        },
    )
    .unwrap_err();
    assert!(matches!(
        pin_err,
        SyncError::Repo(RepoError::EquivocationDetected { .. })
    ));
}

#[test]
fn device_keys_refuses_tampered_sealed_keyring_or_envelopes_against_signed_state() {
    let fx = build_device_chain_fixture();
    let dir = TempTestDir::new("sync-dc-keys-tamper");
    let mut conn = open_chacha_db(&dir, "dc-kt.db", 0x1d);

    let mut wrong_kr = fx.sealed_kr_json.clone();
    wrong_kr["iv"] = Value::String(encode_canonical_base64(&[0xaa_u8; 12]));

    let mut wrong_envs = fx.envs2.clone();
    wrong_envs[0]["wrappedKey"] = Value::String(encode_canonical_base64(&[0xbb_u8; 48]));

    let mut http = ScriptedHttp::new(vec![
        json_resp(
            200,
            &json!({
                "head": { "userId": fx.user_id, "version": 2, "stateHash": fx.hash2 },
                "links": [fx.link1, fx.link2]
            }),
        ),
        // 1) Missing sealedUserKeyring when head_state commits to one
        json_resp(
            200,
            &json!({
                "head": { "userId": fx.user_id, "version": 2, "stateHash": fx.hash2 },
                "keyEnvelopes": fx.envs2,
                "sealedUserKeyring": Value::Null
            }),
        ),
        // 2) Tampered sealedUserKeyring hash (doesn't match head_state.sealed_user_keyring_hash)
        json_resp(
            200,
            &json!({
                "head": { "userId": fx.user_id, "version": 2, "stateHash": fx.hash2 },
                "keyEnvelopes": fx.envs2,
                "sealedUserKeyring": wrong_kr
            }),
        ),
        // 3) Tampered keyEnvelopes hash (doesn't match head_state.key_envelopes_hash)
        json_resp(
            200,
            &json!({
                "head": { "userId": fx.user_id, "version": 2, "stateHash": fx.hash2 },
                "keyEnvelopes": wrong_envs,
                "sealedUserKeyring": fx.sealed_kr_json
            }),
        ),
    ]);
    let clock = FixedClock(100_000);
    let mut client = SyncHttpClient::new("https://api.tearleads.test", &mut http, &clock).unwrap();
    client.set_session(make_session(fx.user_id)).unwrap();

    let synced = sync_user_device_chain(
        &mut conn,
        &mut client,
        SyncUserDeviceChainParams {
            user_id: fx.user_id,
            root_signing_public_key: &fx.root_sign_pk,
            root_recovery_public_key: &fx.root_rec_pk,
            starting_chain: None,
            now_iso: "2026-06-02T00:00:00.000Z",
        },
    )
    .unwrap();
    let head_state = synced.advance.head.as_ref().unwrap();

    let missing_kr = fetch_and_open_user_device_keys(
        &mut client,
        &PureRustBulkCrypto,
        &synced.chain,
        head_state,
        &fx.dev_kem_sk,
    )
    .unwrap_err();
    assert!(matches!(
        missing_kr,
        SyncError::Keying(ref r)
            if r.kind == KeyingRefusalKind::Verification(KeyingVerificationCode::MissingDependency)
    ));

    let bad_kr = fetch_and_open_user_device_keys(
        &mut client,
        &PureRustBulkCrypto,
        &synced.chain,
        head_state,
        &fx.dev_kem_sk,
    )
    .unwrap_err();
    assert!(matches!(
        bad_kr,
        SyncError::Keying(ref r)
            if r.kind == KeyingRefusalKind::Verification(KeyingVerificationCode::HashMismatch)
    ));

    let bad_envs = fetch_and_open_user_device_keys(
        &mut client,
        &PureRustBulkCrypto,
        &synced.chain,
        head_state,
        &fx.dev_kem_sk,
    )
    .unwrap_err();
    assert!(matches!(
        bad_envs,
        SyncError::Keying(ref r)
            if r.kind == KeyingRefusalKind::Verification(KeyingVerificationCode::HashMismatch)
    ));
}
