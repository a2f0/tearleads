//! Tests for `DeviceChainSyncStep` scope-mismatch and mid-flight eviction
//! restarts back to genesis (`afterVersion=0`).

#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use serde_json::json;
use tearleads_client::ports::HttpResponse;
use tearleads_client::repos::org_identity_pins::upsert_org_observed_identity_pin;
use tearleads_client::schema::ensure_all_client_tables;
use tearleads_core::hash::sha256_bytes;
use tearleads_core::keying::base64::encode_canonical_base64;
use tearleads_sqlite::NativeSqliteConnection;
use zeroize::Zeroizing;

use super::*;
use crate::blobs::PureRustBulkCrypto;
use crate::sync::device_chain::{SyncUserDeviceChainParams, sync_user_device_chain_for_org};
use crate::sync::executor::DefaultSyncLaneExecutor;
use crate::sync::http::SyncHttpClient;
use crate::sync::mutations::author::ContainerMutationAuthor;
use crate::sync::mutations::wraps::CallerUnwrapKeys;
use crate::sync::projections_wire::HeldProjectionCitations;
use crate::sync::step_http::{ConcreteStepPorts, StepHttpEnv, StepRuntimeDeps};
use crate::sync::tests::sync_device_chain_tests::{
    DeviceChainFixture, build_device_chain_fixture, make_session, pin_fixture_root_identity,
};
use crate::sync::tests::sync_transport_tests::{ScriptedHttp, json_resp};
use crate::test_support::{FixedClock, TestRng};

const ORIGIN: &str = "https://api.tearleads.test";
const ORG_A: &str = "org-a";
const NOW_ISO: &str = "2026-06-01T00:00:00.000Z";

type TestPorts = ConcreteStepPorts<NativeSqliteConnection, PureRustBulkCrypto, TestRng>;

fn setup_scope_env() -> (
    NativeSqliteConnection,
    DeviceChainFixture,
    DefaultSyncLaneExecutor,
    UserDeviceChain,
) {
    let mut db = NativeSqliteConnection::open_memory().unwrap();
    ensure_all_client_tables(&mut db, 1_765_000_000_000).unwrap();
    let fx = build_device_chain_fixture();
    let author = ContainerMutationAuthor {
        organization_id: ORG_A.to_owned(),
        signer_user_id: "self-user".to_owned(),
        signer_device_id: "self-dev".to_owned(),
        signer_public_key: Vec::new(),
        signer_secret_key: Zeroizing::new(Vec::new()),
    };
    let mut exec = DefaultSyncLaneExecutor::new(
        author,
        CallerUnwrapKeys::default(),
        "documents".to_owned(),
        1,
    );
    let org_v1 = seed_org_v1_chain(&mut db, &mut exec, &fx);
    (db, fx, exec, org_v1)
}

fn pin_org_observed(db: &mut NativeSqliteConnection, fx: &DeviceChainFixture) {
    let sign_b64 = encode_canonical_base64(&fx.root_sign_pk);
    let rec_b64 = encode_canonical_base64(&fx.root_rec_pk);
    let pin = TrustedUserIdentityPin {
        provenance: tearleads_client::repos::identity_pins::IdentityPinProvenance::Observed,
        first_seen_at: NOW_ISO.to_owned(),
        identity_trust_domain: ORIGIN.to_owned(),
        user_id: fx.user_id.to_owned(),
        format_version: 1,
        signing_suite: "ML-DSA-87".to_owned(),
        signing_public_key: sign_b64,
        signing_key_fingerprint: hex_lower(&sha256_bytes(&fx.root_sign_pk)),
        encapsulation_suite: "ML-KEM-1024".to_owned(),
        encapsulation_public_key: rec_b64,
        encapsulation_key_fingerprint: hex_lower(&sha256_bytes(&fx.root_rec_pk)),
    };
    let _ = upsert_org_observed_identity_pin(db, ORG_A, &pin).unwrap();
}

fn make_target(fx: &DeviceChainFixture, starting_chain: UserDeviceChain) -> DeviceChainTarget {
    DeviceChainTarget {
        organization_id: Some(ORG_A.to_owned()),
        user_id: fx.user_id.to_owned(),
        root_signing_public_key: fx.root_sign_pk.clone(),
        root_recovery_public_key: fx.root_rec_pk.clone(),
        starting_chain: Some(starting_chain),
    }
}

fn page_resp(links: &[serde_json::Value], version: u64, state_hash: &str) -> HttpResponse {
    HttpResponse {
        status: 200,
        headers: Vec::new(),
        body: json!({
            "links": links,
            "head": { "version": version, "stateHash": state_hash },
            "hasMore": false,
        })
        .to_string()
        .into_bytes(),
    }
}

fn drive_step(
    step: &mut DeviceChainSyncStep,
    db: &mut NativeSqliteConnection,
    exec: &mut DefaultSyncLaneExecutor,
    incoming: Option<Result<HttpResponse, PortError>>,
) -> ChainSyncProgress {
    let mut rng = TestRng(0x33);
    let mut held = HeldProjectionCitations::default();
    let mut deps = StepRuntimeDeps::<TestPorts> {
        exec,
        storage: db,
        blob_store: None,
        crypto: &PureRustBulkCrypto,
        rng: &mut rng,
        held_citations: &mut held,
        editing_sessions: None,
        env: StepHttpEnv {
            api_origin: ORIGIN,
            bearer_token: Some("tok-test"),
            now_ms: 100_000,
            now_iso: NOW_ISO,
        },
    };
    step.step_with_deps(&mut deps, incoming).unwrap()
}

fn seed_org_v1_chain(
    db: &mut NativeSqliteConnection,
    exec: &mut DefaultSyncLaneExecutor,
    fx: &DeviceChainFixture,
) -> UserDeviceChain {
    pin_org_observed(db, fx);
    let mut http = ScriptedHttp::new(vec![json_resp(
        200,
        &json!({
            "links": [fx.link1],
            "head": { "version": 1, "stateHash": fx.hash1 },
            "hasMore": false,
        }),
    )]);
    let clock = FixedClock(100_000);
    let mut client = SyncHttpClient::new(ORIGIN, &mut http, &clock).unwrap();
    client.set_session(make_session("self")).unwrap();
    let synced = sync_user_device_chain_for_org(
        db,
        &mut client,
        Some(ORG_A),
        SyncUserDeviceChainParams {
            user_id: fx.user_id,
            root_signing_public_key: &fx.root_sign_pk,
            root_recovery_public_key: &fx.root_rec_pk,
            starting_chain: None,
            now_iso: NOW_ISO,
        },
    )
    .unwrap();
    exec.register_org_synced_user_chain(ORG_A, &fx.root_sign_pk, &synced)
        .unwrap();
    synced.chain
}

#[test]
fn scope_mismatch_before_first_page_restarts_from_genesis() {
    // Seed v1 in ORG_A scope, then promote user to a global pin (empty global history).
    let (mut db, fx, mut exec, org_v1) = setup_scope_env();
    pin_fixture_root_identity(&mut db, &fx);

    // Even if constructed with the org v1 starting_chain, prep resolves PinScope::Global
    // (which lacks history) so the very first HTTP request must start from afterVersion=0.
    let mut step = DeviceChainSyncStep::new(make_target(&fx, org_v1));
    let ChainSyncProgress::NeedHttp(req) = drive_step(&mut step, &mut db, &mut exec, None) else {
        panic!("expected NeedHttp");
    };
    assert!(
        !req.url.contains("afterVersion="),
        "expected genesis fetch without afterVersion, got {}",
        req.url
    );
    let done = drive_step(
        &mut step,
        &mut db,
        &mut exec,
        Some(Ok(page_resp(std::slice::from_ref(&fx.link1), 1, &fx.hash1))),
    );
    assert!(matches!(done, ChainSyncProgress::Synced(_)));
}

#[test]
fn mid_flight_eviction_of_scope_history_restarts_from_genesis() {
    let (mut db, fx, mut exec, org_v1) = setup_scope_env();
    let mut step = DeviceChainSyncStep::new(make_target(&fx, org_v1));
    // First request starts incrementally from v1 while ORG_A history is still held.
    let ChainSyncProgress::NeedHttp(req1) = drive_step(&mut step, &mut db, &mut exec, None) else {
        panic!("expected incremental NeedHttp");
    };
    assert!(
        req1.url.contains("afterVersion=1"),
        "expected incremental afterVersion=1, got {}",
        req1.url
    );

    // Evict org-scoped history mid-flight before the incremental response arrives.
    exec.clear_org_observed_user(fx.user_id);

    // Delivering the incremental page must restart cleanly from genesis (afterVersion=0).
    let ChainSyncProgress::NeedHttp(req2) = drive_step(
        &mut step,
        &mut db,
        &mut exec,
        Some(Ok(page_resp(std::slice::from_ref(&fx.link2), 2, &fx.hash2))),
    ) else {
        panic!("expected genesis restart NeedHttp");
    };
    assert!(
        !req2.url.contains("afterVersion="),
        "expected genesis restart without afterVersion, got {}",
        req2.url
    );
    let done = drive_step(
        &mut step,
        &mut db,
        &mut exec,
        Some(Ok(page_resp(
            &[fx.link1.clone(), fx.link2.clone()],
            2,
            &fx.hash2,
        ))),
    );
    assert!(matches!(done, ChainSyncProgress::Synced(_)));
}
