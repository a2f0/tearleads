//! Step-machine transparency enforcement tests for
//! `fetch_user_identity_unpinned`, `PeerChainWarmupStep` (direct & `.holding()`),
//! and `VouchForSignersStep` (`#3771`).

#![allow(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::indexing_slicing,
    clippy::too_many_lines
)]

use serde_json::{Value, json};
use tearleads_client::ports::{HttpHeader, HttpMethod, HttpResponse};
use tearleads_client::repos::identity_pins::{
    IdentityPinProvenance, get_org_observed_identity_pin,
};
use tearleads_core::canonical::{StringMap, StringSet};
use tearleads_core::pqc::ml_dsa87_keygen;
use tearleads_core::transparency::{LogProofBundle, TransparencyTrustManifest};
use tearleads_sqlite::NativeSqliteConnection;
use zeroize::Zeroizing;

use super::transparency_gate_tests::{
    IdentityProofFixture, NOW_ISO, ORIGIN, assert_no_incidents, has_pin, known_sizes_from_request,
    now_unix, pinned_sizes, setup_log,
};
use crate::blobs::PureRustBulkCrypto;
use crate::sync::SyncError;
use crate::sync::auth::ExpectedUserIdentityFingerprints;
use crate::sync::deletions::purge_signers::VouchForSignersStep;
use crate::sync::device_chain_history::fetch_user_identity_unpinned;
use crate::sync::executor::DefaultSyncLaneExecutor;
use crate::sync::executor_peer_warmup::PeerChainWarmupStep;
use crate::sync::mutations::author::{ContainerMutationAuthor, GroupPrincipalPolicyRef};
use crate::sync::mutations::wraps::CallerUnwrapKeys;
use crate::sync::proj::projections_citations::HeldProjectionCitations;
use crate::sync::step_http::{ConcreteStepPorts, StepHttpEnv, StepRuntimeDeps, SyncStepProgress};
use crate::sync::tests::sync_transport_tests::{ScriptedHttp, authed_client, json_resp};
use crate::test_support::TestRng;

type TestStepDeps<'a> =
    StepRuntimeDeps<'a, ConcreteStepPorts<NativeSqliteConnection, PureRustBulkCrypto, TestRng>>;

pub(super) fn make_executor(manifest: TransparencyTrustManifest) -> DefaultSyncLaneExecutor {
    let (pk, sk) = ml_dsa87_keygen(&[0x33; 32]).unwrap();
    let author = ContainerMutationAuthor {
        organization_id: "org-1".to_owned(),
        signer_user_id: "user-self".to_owned(),
        signer_device_id: "dev-self".to_owned(),
        signer_public_key: pk,
        signer_secret_key: Zeroizing::new(sk),
    };
    let mut exec =
        DefaultSyncLaneExecutor::new(author, CallerUnwrapKeys::default(), "workspace", 1);
    exec.set_transparency_manifest(Some(manifest));
    exec
}

pub(super) fn ok_http(body: &Value) -> HttpResponse {
    HttpResponse {
        status: 200,
        headers: vec![HttpHeader {
            name: "content-type".to_owned(),
            value: "application/json".to_owned(),
        }],
        body: serde_json::to_vec(body).unwrap(),
    }
}

fn assert_warmup_enforces(
    deps: &mut TestStepDeps<'_>,
    user: &IdentityProofFixture,
    bundle: &LogProofBundle,
    expected_before: (u64, u64),
    expected_after: (u64, u64),
    holding: bool,
) {
    let build = |attempted: &StringSet| {
        let s = PeerChainWarmupStep::new_in(None, vec![user.user_id.clone()], attempted);
        if holding { s.holding() } else { s }
    };
    let mut attempted = StringSet::new();
    let mut bad = build(&attempted);
    let SyncStepProgress::NeedHttp(req) = bad.step(deps, None, &mut attempted).unwrap() else {
        panic!("expected identity request");
    };
    assert_eq!(req.method, HttpMethod::Get);
    assert_eq!(known_sizes_from_request(&req), expected_before);
    let err = bad
        .step(deps, Some(Ok(ok_http(&user.base_json))), &mut attempted)
        .expect_err("peer warmup must refuse missing transparencyProof");
    assert!(matches!(err, SyncError::TransparencyProofRefused(_)));
    assert!(!has_pin(deps.storage, &user.user_id));

    attempted.clear();
    let mut ok_step = build(&attempted);
    let SyncStepProgress::NeedHttp(req_ok) = ok_step.step(deps, None, &mut attempted).unwrap()
    else {
        panic!("expected identity request");
    };
    assert_eq!(known_sizes_from_request(&req_ok), expected_before);
    let SyncStepProgress::NeedHttp(dev_req) = ok_step
        .step(
            deps,
            Some(Ok(ok_http(&user.with_bundle(bundle)))),
            &mut attempted,
        )
        .unwrap()
    else {
        panic!("expected device-states follow-up request");
    };
    assert!(dev_req.url.contains("/auth/device-states/"));
    assert_eq!(has_pin(deps.storage, &user.user_id), !holding);
    assert_eq!(pinned_sizes(deps.storage), expected_after);
}

pub(super) fn setup_purge_vouch_step(
    exec: &mut DefaultSyncLaneExecutor,
    target: &IdentityProofFixture,
) -> (
    VouchForSignersStep,
    crate::sync::deletions::purge_parse::VerifiedPurgePath,
) {
    let mut member_ids = StringMap::new();
    let _ = member_ids.insert(target.user_id.clone(), target.bundle_fingerprint());
    let _ = exec.split_trust_mut().3.insert(
        "grp-purge".to_owned(),
        GroupPrincipalPolicyRef {
            principal_id: "grp-purge".to_owned(),
            version: 1,
            key_epoch: 1,
            state_hash: "a".repeat(64),
            key_fingerprint: "b".repeat(64),
            encapsulation_public_key_b64: String::new(),
            member_user_ids: vec![target.user_id.clone()],
            member_identities: member_ids,
            historical_heads: Vec::new(),
        },
    );
    let verified_entry = json!({
        "manifestHash": "c".repeat(64),
        "manifest": { "organizationId": "org-1" },
        "state": {
            "containerId": "ctr-purge",
            "organizationId": "org-1",
            "epoch": 1,
            "referencedPrincipalHeads": [{
                "principalType": "group",
                "principalId": "grp-purge",
                "version": 1,
                "keyEpoch": 1,
                "stateHash": "a".repeat(64),
                "keyFingerprint": "b".repeat(64),
            }]
        }
    });
    let head =
        crate::sync::deletions::purge_wire::CanonicalContainerHead::from_verified_entry_for_test(
            &verified_entry,
        )
        .expect("test verified container head");
    let verified_path =
        crate::sync::deletions::purge_parse::VerifiedPurgePath::from_heads(vec![head]);
    let step = VouchForSignersStep::new(
        "org-1".to_owned(),
        vec![target.user_id.clone()],
        verified_path.clone(),
        crate::sync::deletions::purge_wire::PurgeHistoryEvidence::empty_for_test(),
    );
    (step, verified_path)
}

#[test]
fn unpinned_peer_warmup_and_purge_signers_enforce_transparency() {
    let (mut db, mut fx, manifest, clock) = setup_log(0x16);
    let u1 = IdentityProofFixture::new("u-unpinned", 112);
    let u2 = IdentityProofFixture::new("u-warmup-direct", 113);
    let u3 = IdentityProofFixture::new("u-warmup-held", 114);
    let u4 = IdentityProofFixture::new("u-purge", 115);
    let b1 = {
        let i = fx.append(&u1.leaf);
        fx.bundle((1, 1), (0, 0), now_unix(), &[i], 1)
    };
    let b2 = {
        let i = fx.append(&u2.leaf);
        fx.bundle((2, 2), (1, 1), now_unix(), &[i], 2)
    };
    let b3 = {
        let i = fx.append(&u3.leaf);
        fx.bundle((3, 3), (2, 2), now_unix(), &[i], 3)
    };
    let b4 = {
        let i = fx.append(&u4.leaf);
        fx.bundle((4, 4), (3, 3), now_unix(), &[i], 4)
    };

    // 1. fetch_user_identity_unpinned: refuses stripped proof, accepts valid proof without pinning user.
    {
        let mut http = ScriptedHttp::new(vec![
            json_resp(200, &u1.base_json),
            json_resp(200, &u1.with_bundle(&b1)),
        ]);
        let mut client = authed_client(&mut http, &clock);
        client.set_transparency_manifest(Some(manifest.clone()));
        let err = fetch_user_identity_unpinned(
            &mut db,
            &mut client,
            &u1.user_id,
            IdentityPinProvenance::Observed,
            NOW_ISO,
            ExpectedUserIdentityFingerprints::default(),
        )
        .expect_err("unpinned read must refuse missing transparencyProof");
        assert!(matches!(err, SyncError::TransparencyProofRefused(_)));
        let pin = fetch_user_identity_unpinned(
            &mut db,
            &mut client,
            &u1.user_id,
            IdentityPinProvenance::Observed,
            NOW_ISO,
            ExpectedUserIdentityFingerprints::default(),
        )
        .unwrap()
        .unwrap();
        assert_eq!(pin.user_id, u1.user_id);
        assert_eq!(known_sizes_from_request(&http.seen[1]), (0, 0));
        assert!(!has_pin(&mut db, &u1.user_id));
        assert_eq!(pinned_sizes(&mut db), (1, 1));
    }

    // 2. PeerChainWarmupStep (direct-pin & .holding() paths) + 3. VouchForSignersStep.
    let mut exec = make_executor(manifest);
    let (mut bad_vouch, verified_path) = setup_purge_vouch_step(&mut exec, &u4);
    let mut rng = TestRng(77);
    let mut held_citations = HeldProjectionCitations::default();
    let env = StepHttpEnv {
        api_origin: ORIGIN,
        bearer_token: Some("tok-test"),
        now_ms: now_unix() * 1_000,
        now_iso: NOW_ISO,
    };
    let mut deps =
        StepRuntimeDeps::<ConcreteStepPorts<NativeSqliteConnection, PureRustBulkCrypto, TestRng>> {
            exec: &mut exec,
            storage: &mut db,
            blob_store: None,
            crypto: &PureRustBulkCrypto,
            rng: &mut rng,
            held_citations: &mut held_citations,
            editing_sessions: None,
            env,
        };

    assert_warmup_enforces(&mut deps, &u2, &b2, (1, 1), (2, 2), false);
    assert_warmup_enforces(&mut deps, &u3, &b3, (2, 2), (3, 3), true);

    let SyncStepProgress::NeedHttp(p_req) = bad_vouch.step(&mut deps, None).unwrap() else {
        panic!("expected purge signer identity request");
    };
    assert_eq!(known_sizes_from_request(&p_req), (3, 3));
    let err_purge = bad_vouch
        .step(&mut deps, Some(Ok(ok_http(&u4.base_json))))
        .expect_err("purge signers must refuse missing transparencyProof");
    assert!(matches!(err_purge, SyncError::TransparencyProofRefused(_)));
    assert!(
        get_org_observed_identity_pin(deps.storage, ORIGIN, "org-1", &u4.user_id)
            .unwrap()
            .is_none()
    );

    let mut ok_vouch = VouchForSignersStep::new(
        "org-1".to_owned(),
        vec![u4.user_id.clone()],
        verified_path,
        crate::sync::deletions::purge_wire::PurgeHistoryEvidence::empty_for_test(),
    );
    let _ = ok_vouch.step(&mut deps, None).unwrap();
    let SyncStepProgress::Done(()) = ok_vouch
        .step(&mut deps, Some(Ok(ok_http(&u4.with_bundle(&b4)))))
        .unwrap()
    else {
        panic!("expected purge signer vouching completion");
    };
    assert!(
        get_org_observed_identity_pin(deps.storage, ORIGIN, "org-1", &u4.user_id)
            .unwrap()
            .is_some()
    );
    assert_eq!(pinned_sizes(deps.storage), (4, 4));
    assert_no_incidents(deps.storage);
}
