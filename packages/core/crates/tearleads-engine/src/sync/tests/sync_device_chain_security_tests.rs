#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use serde_json::{Value, json};
use tearleads_client::ports::HttpResponse;
use tearleads_client::repos::RepoError;
use tearleads_core::keying::base64::encode_canonical_base64;
use tearleads_core::keying::device::progress::UserDeviceChain;
use tearleads_core::keying::device::state::UserDeviceState;
use tearleads_core::keying::{KeyingRefusalKind, KeyingVerificationCode, read_artifact};
use tearleads_core::pqc::ml_dsa87_keygen;
use tearleads_sqlite::NativeSqliteConnection;

use super::sync_device_chain_tests::{
    DeviceChainFixture, build_device_chain_fixture, extend_chain_link, make_session,
    pin_fixture_root_identity,
};
use super::sync_transport_tests::{ScriptedHttp, json_resp};
use crate::blobs::PureRustBulkCrypto;
use crate::sync::device_chain::{
    MAX_DEVICE_CHAIN_PAGES, SyncUserDeviceChainParams, SyncedUserDeviceChain,
    USER_DEVICE_CHAIN_PAGE_LIMIT, fetch_and_open_user_device_keys, sync_user_device_chain,
};
use crate::sync::http::SyncHttpClient;
use crate::sync::{SyncError, artifact_from_json};
use crate::test_support::{FixedClock, TempTestDir, open_chacha_db};

struct DeviceChainTestEnv {
    fx: DeviceChainFixture,
    conn: NativeSqliteConnection,
    clock: FixedClock,
    // Keep last so `conn` drops before `TempTestDir` cleans up.
    _dir: TempTestDir,
}

impl DeviceChainTestEnv {
    fn new(dir_prefix: &str, db_name: &str, db_seed: u8, pin_root: bool) -> Self {
        let fx = build_device_chain_fixture();
        let dir = TempTestDir::new(dir_prefix);
        let mut conn = open_chacha_db(&dir, db_name, db_seed);
        if pin_root {
            pin_fixture_root_identity(&mut conn, &fx);
        }
        Self {
            fx,
            conn,
            clock: FixedClock(100_000),
            _dir: dir,
        }
    }
}

fn chain_client<'a>(
    http: &'a mut ScriptedHttp,
    clock: &'a FixedClock,
    user_id: &str,
) -> SyncHttpClient<'a, ScriptedHttp, FixedClock> {
    let mut client = SyncHttpClient::new("https://api.tearleads.test", http, clock).unwrap();
    client.set_session(make_session(user_id)).unwrap();
    client
}

fn head_links_resp(user_id: &str, version: u64, state_hash: &str, links: &[Value]) -> HttpResponse {
    json_resp(
        200,
        &json!({
            "head": { "userId": user_id, "version": version, "stateHash": state_hash },
            "links": links,
        }),
    )
}

fn sync_chain_with_root(
    conn: &mut NativeSqliteConnection,
    client: &mut SyncHttpClient<'_, ScriptedHttp, FixedClock>,
    fx: &DeviceChainFixture,
    root_sign_pk: &[u8],
    starting_chain: Option<UserDeviceChain>,
    now_iso: &str,
) -> Result<SyncedUserDeviceChain, SyncError> {
    sync_user_device_chain(
        conn,
        client,
        SyncUserDeviceChainParams {
            user_id: fx.user_id,
            root_signing_public_key: root_sign_pk,
            root_recovery_public_key: &fx.root_rec_pk,
            starting_chain,
            now_iso,
        },
    )
}

fn sync_chain(
    conn: &mut NativeSqliteConnection,
    client: &mut SyncHttpClient<'_, ScriptedHttp, FixedClock>,
    fx: &DeviceChainFixture,
    starting_chain: Option<UserDeviceChain>,
    now_iso: &str,
) -> Result<SyncedUserDeviceChain, SyncError> {
    sync_chain_with_root(conn, client, fx, &fx.root_sign_pk, starting_chain, now_iso)
}

#[test]
fn device_chain_handles_incremental_sync_head_mismatch_and_forked_checkpoint_equivocation() {
    let mut env = DeviceChainTestEnv::new("sync-dc-sec", "dc-sec.db", 0x1b, true);
    let fx = &env.fx;
    let (alt_link3, alt_hash3) = extend_chain_link(
        &fx.alt_link2,
        &fx.alt_hash2,
        3,
        "2026-06-02T00:00:02.000Z",
        &fx.dev_sign_priv,
    );
    let mut http = ScriptedHttp::new(vec![
        // 1) Initial sync to v1
        head_links_resp(fx.user_id, 1, &fx.hash1, std::slice::from_ref(&fx.link1)),
        // 2) Incremental advance from starting_chain (v1 -> v2) sends ?afterVersion=1
        head_links_resp(fx.user_id, 2, &fx.hash2, std::slice::from_ref(&fx.link2)),
        // 3) Server head version disagrees with verified chain version (claims 99 while links reach 2)
        head_links_resp(
            fx.user_id,
            99,
            &fx.hash2,
            &[fx.link1.clone(), fx.link2.clone()],
        ),
        // 4) Server head stateHash disagrees with verified chain hash
        head_links_resp(
            fx.user_id,
            2,
            &"0".repeat(64),
            &[fx.link1.clone(), fx.link2.clone()],
        ),
        // 5) Same-version equivocation: validly signed alternate v2 with different stateHash
        head_links_resp(
            fx.user_id,
            2,
            &fx.alt_hash2,
            &[fx.link1.clone(), fx.alt_link2.clone()],
        ),
        // 6) Fork-and-outpace equivocation: validly signed v3 chain splitting off before stored v2 checkpoint!
        head_links_resp(
            fx.user_id,
            3,
            &alt_hash3,
            &[fx.link1.clone(), fx.alt_link2.clone(), alt_link3],
        ),
    ]);
    let mut client = chain_client(&mut http, &env.clock, fx.user_id);

    let s1 = sync_chain(
        &mut env.conn,
        &mut client,
        fx,
        None,
        "2026-06-01T00:00:00.000Z",
    )
    .unwrap();
    assert_eq!(s1.checkpoint.version, 1);

    let s2 = sync_chain(
        &mut env.conn,
        &mut client,
        fx,
        Some(s1.chain),
        "2026-06-02T00:00:00.000Z",
    )
    .unwrap();
    assert_eq!(s2.checkpoint.version, 2);
    assert!(client.http().seen[1].url.contains("?afterVersion=1"));

    let ts = "2026-06-03T00:00:00.000Z";
    // Server head.version and head.stateHash mismatches must refuse with Protocol.
    assert!(matches!(
        sync_chain(&mut env.conn, &mut client, fx, None, ts).unwrap_err(),
        SyncError::Protocol(_)
    ));
    assert!(matches!(
        sync_chain(&mut env.conn, &mut client, fx, None, ts).unwrap_err(),
        SyncError::Protocol(_)
    ));
    // Same-version equivocation & fork-and-outpace equivocation MUST refuse with EquivocationDetected!
    assert!(matches!(
        sync_chain(&mut env.conn, &mut client, fx, None, ts).unwrap_err(),
        SyncError::Repo(RepoError::EquivocationDetected(_))
    ));
    assert!(matches!(
        sync_chain(&mut env.conn, &mut client, fx, None, ts).unwrap_err(),
        SyncError::Repo(RepoError::EquivocationDetected(_))
    ));
}

#[test]
fn device_chain_refuses_mismatched_or_ahead_starting_chain_against_stored_checkpoint() {
    let mut env = DeviceChainTestEnv::new("sync-dc-start-cp", "dc-scp.db", 0x1f, true);
    let fx = &env.fx;
    let mut http = ScriptedHttp::new(vec![
        // 1) Sync to v1 so durable checkpoint is at v1.
        head_links_resp(fx.user_id, 1, &fx.hash1, std::slice::from_ref(&fx.link1)),
        // 2) Starting chain at v1 with tampered head_state_hash (empty delta) -> EquivocationDetected!
        head_links_resp(fx.user_id, 1, &"f".repeat(64), &[]),
        // 3) Starting chain at v2 (ahead of stored v1 checkpoint) -> Protocol error!
        head_links_resp(fx.user_id, 2, &fx.hash2, &[]),
    ]);
    let mut client = chain_client(&mut http, &env.clock, fx.user_id);

    let s1 = sync_chain(
        &mut env.conn,
        &mut client,
        fx,
        None,
        "2026-06-01T00:00:00.000Z",
    )
    .unwrap();

    // Case B: starting_chain at cp.version (1) with mismatched head_state_hash.
    let mut mismatched_start = s1.chain.clone();
    mismatched_start.head_state_hash = Some("f".repeat(64));
    let mismatch_err = sync_chain(
        &mut env.conn,
        &mut client,
        fx,
        Some(mismatched_start),
        "2026-06-02T00:00:00.000Z",
    )
    .unwrap_err();
    assert!(matches!(
        mismatch_err,
        SyncError::Repo(RepoError::EquivocationDetected(_))
    ));

    // Case C: starting_chain ahead of stored checkpoint (v2 vs stored v1).
    let mut ahead_start = s1.chain;
    ahead_start.head_version = 2.0;
    ahead_start.head_state_hash = Some(fx.hash2.clone());
    let ahead_err = sync_chain(
        &mut env.conn,
        &mut client,
        fx,
        Some(ahead_start),
        "2026-06-02T00:00:00.000Z",
    )
    .unwrap_err();
    assert!(matches!(ahead_err, SyncError::Protocol(_)));
}

#[test]
fn device_chain_paginates_across_real_64_link_page_boundary_with_valid_signatures() {
    let mut env = DeviceChainTestEnv::new("sync-dc-multipage", "dc-mp.db", 0x1e, true);
    let fx = &env.fx;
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
    let page1 = &all_links[..USER_DEVICE_CHAIN_PAGE_LIMIT];
    let page2 = &all_links[USER_DEVICE_CHAIN_PAGE_LIMIT..];

    let mut http = ScriptedHttp::new(vec![
        head_links_resp(fx.user_id, 65, &prev_hash, page1),
        head_links_resp(fx.user_id, 65, &prev_hash, page2),
    ]);
    let mut client = chain_client(&mut http, &env.clock, fx.user_id);

    let synced = sync_chain(
        &mut env.conn,
        &mut client,
        fx,
        None,
        "2026-06-02T01:00:00.000Z",
    )
    .unwrap();
    assert_eq!(synced.checkpoint.version, 65);
    assert_eq!(synced.checkpoint.state_hash, prev_hash);
    assert_eq!(client.http().seen.len(), 2);
    assert!(client.http().seen[1].url.contains("?afterVersion=64"));
}

#[test]
fn device_chain_refuses_pagination_overflow_and_root_pin_conflict() {
    let mut env = DeviceChainTestEnv::new("sync-dc-overflow", "dc-ov.db", 0x1c, false);
    let fx = &env.fx;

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
    let mut client = chain_client(&mut http, &env.clock, fx.user_id);
    let ts = "2026-06-03T00:00:00.000Z";

    // 0) Unpinned root identity MUST refuse BEFORE issuing any HTTP request!
    let unpinned_err = sync_chain(&mut env.conn, &mut client, fx, None, ts).unwrap_err();
    assert!(matches!(unpinned_err, SyncError::Protocol(_)));
    assert_eq!(client.http().seen.len(), 0);

    pin_fixture_root_identity(&mut env.conn, fx);

    let ov_err = sync_chain(&mut env.conn, &mut client, fx, None, ts).unwrap_err();
    assert!(matches!(ov_err, SyncError::Protocol(ref msg) if msg.contains("maximum")));
    assert_eq!(client.http().seen.len(), MAX_DEVICE_CHAIN_PAGES);

    // 2) Root identity pin conflict: attempt sync with a different root signing key.
    let (other_root_pub, _) = ml_dsa87_keygen(&[0x99_u8; 32]).unwrap();
    let pin_err = sync_chain_with_root(&mut env.conn, &mut client, fx, &other_root_pub, None, ts)
        .unwrap_err();
    assert!(matches!(
        pin_err,
        SyncError::Repo(RepoError::EquivocationDetected(_))
    ));
}

fn build_tampered_keys_responses(fx: &DeviceChainFixture) -> Vec<HttpResponse> {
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
        head_links_resp(
            fx.user_id,
            2,
            &fx.hash2,
            &[fx.link1.clone(), fx.link2.clone()],
        ),
        mk(&fx.hash2, &fx.envs2, &Value::Null),
        mk(&fx.hash2, &fx.envs2, &wrong_kr),
        mk(&fx.hash2, &wrong_envs, &fx.sealed_kr_json),
        mk(&fx.alt_hash2, &fx.envs2, &fx.sealed_kr_json),
    ]
}

#[test]
fn device_keys_refuses_tampered_sealed_keyring_or_envelopes_against_signed_state() {
    let mut env = DeviceChainTestEnv::new("sync-dc-keys-tamper", "dc-kt.db", 0x1d, true);
    let fx = &env.fx;
    let mut http = ScriptedHttp::new(build_tampered_keys_responses(fx));
    let mut client = chain_client(&mut http, &env.clock, fx.user_id);

    let synced = sync_chain(
        &mut env.conn,
        &mut client,
        fx,
        None,
        "2026-06-02T00:00:00.000Z",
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
        &mut env.conn,
        &mut client,
        &PureRustBulkCrypto,
        &synced.chain,
        &alt_head_state,
        &fx.dev_kem_sk,
    )
    .unwrap_err();
    assert!(matches!(alt_err, SyncError::Protocol(_)));
    assert_eq!(client.http().seen.len(), seen_before);

    let fetch = |db: &mut _, c: &mut _| {
        fetch_and_open_user_device_keys(
            db,
            c,
            &PureRustBulkCrypto,
            &synced.chain,
            head_state,
            &fx.dev_kem_sk,
        )
        .unwrap_err()
    };

    assert!(matches!(
        fetch(&mut env.conn, &mut client),
        SyncError::Keying(ref r)
            if r.kind == KeyingRefusalKind::Verification(KeyingVerificationCode::MissingDependency)
    ));
    assert!(matches!(
        fetch(&mut env.conn, &mut client),
        SyncError::Keying(ref r)
            if r.kind == KeyingRefusalKind::Verification(KeyingVerificationCode::HashMismatch)
    ));
    assert!(matches!(
        fetch(&mut env.conn, &mut client),
        SyncError::Keying(ref r)
            if r.kind == KeyingRefusalKind::Verification(KeyingVerificationCode::HashMismatch)
    ));
    assert!(matches!(
        fetch(&mut env.conn, &mut client),
        SyncError::Protocol(_)
    ));
}
