#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use serde_json::{Value, json};
use tearleads_client::repos::RepoError;
use tearleads_client::repos::identity_pins::{
    IdentityPinProvenance, TrustedUserIdentityPin, upsert_trusted_user_identity_pin,
};
use tearleads_core::hash::sha256_bytes;
use tearleads_core::keying::base64::encode_canonical_base64;
use tearleads_core::keying::device::state::UserDeviceState;
use tearleads_core::keying::{KeyingRefusalKind, KeyingVerificationCode, read_artifact};
use tearleads_core::pqc::ml_dsa87_keygen;

use crate::blobs::PureRustBulkCrypto;
use crate::sync::device_chain::{
    MAX_DEVICE_CHAIN_PAGES, SyncUserDeviceChainParams, USER_DEVICE_CHAIN_PAGE_LIMIT,
    fetch_and_open_user_device_keys, sync_user_device_chain,
};
use crate::sync::http::SyncHttpClient;
use crate::sync::{SyncError, artifact_from_json, hex_lower};
use crate::sync_device_chain_tests::{build_device_chain_fixture, extend_chain_link, make_session};
use crate::sync_transport_tests::{ScriptedHttp, json_resp};
use crate::test_support::{FixedClock, TempTestDir, open_chacha_db};

#[test]
fn device_chain_handles_incremental_sync_head_mismatch_and_forked_checkpoint_equivocation() {
    let fx = build_device_chain_fixture();
    let (alt_link3, alt_hash3) = extend_chain_link(
        &fx.alt_link2,
        &fx.alt_hash2,
        3,
        "2026-06-02T00:00:02.000Z",
        &fx.dev_sign_priv,
    );
    let dir = TempTestDir::new("sync-dc-sec");
    let mut conn = open_chacha_db(&dir, "dc-sec.db", 0x1b);
    let mut http = ScriptedHttp::new(vec![
        // 1) Initial sync to v1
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
        // 6) Fork-and-outpace equivocation: validly signed v3 chain splitting off before stored v2 checkpoint!
        json_resp(
            200,
            &json!({
                "head": { "userId": fx.user_id, "version": 3, "stateHash": alt_hash3 },
                "links": [fx.link1, fx.alt_link2, alt_link3]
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

    // Fork-and-outpace equivocation (validly signed v3 that omits stored v2) MUST refuse!
    let fork_err = sync_from(&mut conn, &mut client, None, "2026-06-03T00:00:00.000Z").unwrap_err();
    assert!(matches!(
        fork_err,
        SyncError::Repo(RepoError::EquivocationDetected { .. })
    ));
}

#[test]
fn device_chain_refuses_mismatched_or_ahead_starting_chain_against_stored_checkpoint() {
    let fx = build_device_chain_fixture();
    let dir = TempTestDir::new("sync-dc-start-cp");
    let mut conn = open_chacha_db(&dir, "dc-scp.db", 0x1f);
    let mut http = ScriptedHttp::new(vec![
        // 1) Sync to v1 so durable checkpoint is at v1.
        json_resp(
            200,
            &json!({
                "head": { "userId": fx.user_id, "version": 1, "stateHash": fx.hash1 },
                "links": [fx.link1]
            }),
        ),
        // 2) Starting chain at v1 with tampered head_state_hash (empty delta) -> EquivocationDetected!
        json_resp(
            200,
            &json!({
                "head": { "userId": fx.user_id, "version": 1, "stateHash": "f".repeat(64) },
                "links": []
            }),
        ),
        // 3) Starting chain at v2 (ahead of stored v1 checkpoint) -> Protocol error!
        json_resp(
            200,
            &json!({
                "head": { "userId": fx.user_id, "version": 2, "stateHash": fx.hash2 },
                "links": []
            }),
        ),
    ]);
    let clock = FixedClock(100_000);
    let mut client = SyncHttpClient::new("https://api.tearleads.test", &mut http, &clock).unwrap();
    client.set_session(make_session(fx.user_id)).unwrap();

    let s1 = sync_user_device_chain(
        &mut conn,
        &mut client,
        SyncUserDeviceChainParams {
            user_id: fx.user_id,
            root_signing_public_key: &fx.root_sign_pk,
            root_recovery_public_key: &fx.root_rec_pk,
            starting_chain: None,
            now_iso: "2026-06-01T00:00:00.000Z",
        },
    )
    .unwrap();

    // Case B: starting_chain at cp.version (1) with mismatched head_state_hash.
    let mut mismatched_start = s1.chain.clone();
    mismatched_start.head_state_hash = Some("f".repeat(64));
    let mismatch_err = sync_user_device_chain(
        &mut conn,
        &mut client,
        SyncUserDeviceChainParams {
            user_id: fx.user_id,
            root_signing_public_key: &fx.root_sign_pk,
            root_recovery_public_key: &fx.root_rec_pk,
            starting_chain: Some(mismatched_start),
            now_iso: "2026-06-02T00:00:00.000Z",
        },
    )
    .unwrap_err();
    assert!(matches!(
        mismatch_err,
        SyncError::Repo(RepoError::EquivocationDetected { .. })
    ));

    // Case C: starting_chain ahead of stored checkpoint (v2 vs stored v1).
    let mut ahead_start = s1.chain;
    ahead_start.head_version = 2.0;
    ahead_start.head_state_hash = Some(fx.hash2.clone());
    let ahead_err = sync_user_device_chain(
        &mut conn,
        &mut client,
        SyncUserDeviceChainParams {
            user_id: fx.user_id,
            root_signing_public_key: &fx.root_sign_pk,
            root_recovery_public_key: &fx.root_rec_pk,
            starting_chain: Some(ahead_start),
            now_iso: "2026-06-02T00:00:00.000Z",
        },
    )
    .unwrap_err();
    assert!(matches!(ahead_err, SyncError::Protocol(_)));
}

#[test]
fn device_chain_paginates_across_real_64_link_page_boundary_with_valid_signatures() {
    let fx = build_device_chain_fixture();
    let mut all_links = vec![fx.link1.clone(), fx.link2.clone()];
    let mut prev_link = fx.link2.clone();
    let mut prev_hash = fx.hash2.clone();
    for ver in 3..=65_u64 {
        let mins = ver / 60;
        let secs = ver % 60;
        let ts = format!("2026-06-02T00:{mins:02}:{secs:02}.000Z");
        let (next_link, next_hash) =
            extend_chain_link(&prev_link, &prev_hash, ver, &ts, &fx.dev_sign_priv);
        all_links.push(next_link.clone());
        prev_link = next_link;
        prev_hash = next_hash;
    }
    assert_eq!(all_links.len(), USER_DEVICE_CHAIN_PAGE_LIMIT + 1);
    let page1 = all_links[..USER_DEVICE_CHAIN_PAGE_LIMIT].to_vec();
    let page2 = all_links[USER_DEVICE_CHAIN_PAGE_LIMIT..].to_vec();

    let dir = TempTestDir::new("sync-dc-multipage");
    let mut conn = open_chacha_db(&dir, "dc-mp.db", 0x1e);
    let mut http = ScriptedHttp::new(vec![
        json_resp(
            200,
            &json!({
                "head": { "userId": fx.user_id, "version": 65, "stateHash": prev_hash },
                "links": page1
            }),
        ),
        json_resp(
            200,
            &json!({
                "head": { "userId": fx.user_id, "version": 65, "stateHash": prev_hash },
                "links": page2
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
            now_iso: "2026-06-02T01:00:00.000Z",
        },
    )
    .unwrap();
    assert_eq!(synced.checkpoint.version, 65);
    assert_eq!(synced.checkpoint.state_hash, prev_hash);
    assert_eq!(client.http().seen.len(), 2);
    assert!(client.http().seen[1].url.contains("?afterVersion=64"));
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

fn build_tampered_keys_responses(
    fx: &crate::sync_device_chain_tests::DeviceChainFixture,
) -> Vec<tearleads_client::ports::HttpResponse> {
    let mut wrong_kr = fx.sealed_kr_json.clone();
    wrong_kr["iv"] = Value::String(encode_canonical_base64(&[0xaa_u8; 12]));
    let mut wrong_envs = fx.envs2.clone();
    wrong_envs[0]["wrappedKey"] = Value::String(encode_canonical_base64(&[0xbb_u8; 48]));
    let mk = |hash: &str, envs: &Value, kr: &Value| {
        json_resp(
            200,
            &json!({
                "head": { "userId": fx.user_id, "version": 2, "stateHash": hash },
                "keyEnvelopes": envs,
                "sealedUserKeyring": kr
            }),
        )
    };
    vec![
        json_resp(
            200,
            &json!({
                "head": { "userId": fx.user_id, "version": 2, "stateHash": fx.hash2 },
                "links": [fx.link1, fx.link2]
            }),
        ),
        mk(&fx.hash2, &fx.envs2, &Value::Null),
        mk(&fx.hash2, &fx.envs2, &wrong_kr),
        mk(&fx.hash2, &wrong_envs, &fx.sealed_kr_json),
        mk(&fx.alt_hash2, &fx.envs2, &fx.sealed_kr_json),
    ]
}

#[test]
fn device_keys_refuses_tampered_sealed_keyring_or_envelopes_against_signed_state() {
    let fx = build_device_chain_fixture();
    let dir = TempTestDir::new("sync-dc-keys-tamper");
    let mut conn = open_chacha_db(&dir, "dc-kt.db", 0x1d);
    let mut http = ScriptedHttp::new(build_tampered_keys_responses(&fx));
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

    let mut alt_state_unsigned = fx.alt_link2["state"].clone();
    alt_state_unsigned
        .as_object_mut()
        .unwrap()
        .remove("signature");
    let alt_art = artifact_from_json(&alt_state_unsigned).unwrap();
    let alt_head_state = read_artifact(Some(&alt_art), "state", UserDeviceState::normalize)
        .unwrap()
        .unwrap();
    let seen_before = client.http().seen.len();
    let alt_err = fetch_and_open_user_device_keys(
        &mut client,
        &PureRustBulkCrypto,
        &synced.chain,
        &alt_head_state,
        &fx.dev_kem_sk,
    )
    .unwrap_err();
    assert!(matches!(alt_err, SyncError::Protocol(_)));
    assert_eq!(client.http().seen.len(), seen_before);

    let fetch = |c: &mut _| {
        fetch_and_open_user_device_keys(
            c,
            &PureRustBulkCrypto,
            &synced.chain,
            head_state,
            &fx.dev_kem_sk,
        )
        .unwrap_err()
    };

    assert!(matches!(
        fetch(&mut client),
        SyncError::Keying(ref r)
            if r.kind == KeyingRefusalKind::Verification(KeyingVerificationCode::MissingDependency)
    ));
    assert!(matches!(
        fetch(&mut client),
        SyncError::Keying(ref r)
            if r.kind == KeyingRefusalKind::Verification(KeyingVerificationCode::HashMismatch)
    ));
    assert!(matches!(
        fetch(&mut client),
        SyncError::Keying(ref r)
            if r.kind == KeyingRefusalKind::Verification(KeyingVerificationCode::HashMismatch)
    ));
    assert!(matches!(fetch(&mut client), SyncError::Protocol(_)));
}
