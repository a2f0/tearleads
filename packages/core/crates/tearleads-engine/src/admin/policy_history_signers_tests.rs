//! A signature has to be checked, and the server denies that whoever made it exists.
#![allow(clippy::unwrap_used, clippy::panic)]

use serde_json::{Value, json};
use tearleads_core::canonical::{StringSet, device_signer_name};
use tearleads_core::keying::{KeyingRefusalKind, KeyingVerificationCode};
use tearleads_sqlite::NativeSqliteConnection;

use super::policy_history_signers::{SignerWarmup, SignerWarmupInput};
use super::policy_history_walk::{HistoryWalkState, VerifiedPageSlice};
use crate::sync::held_people_fixtures::has_seen_other_devices;
use crate::sync::tests::sync_device_chain_tests::{
    DeviceChainFixture, build_device_chain_fixture, pin_fixture_root_identity,
};
use crate::sync::tests::sync_transport_tests::{ScriptedHttp, authed_client, json_resp};
use crate::sync::verified_read::{VerifiedReadCall, VerifiedReadProgress};
use crate::sync::{
    ProjectionWireSlice, SyncError, WriterKeyMap, warm_missing_projection_device_signers,
};
use crate::test_support::{FixedClock, TempTestDir, open_chacha_db};

const ORIGIN: &str = "https://api.tearleads.test";
const NOW: &str = "2026-06-02T00:00:00.000Z";

/// Runs `read` on a device that knows who Dana is. A server that denies her is refused if this
/// device has verified her devices. Otherwise `read` goes on without her.
fn denies_dana(
    name: &str,
    read: impl Fn(&mut NativeSqliteConnection, &DeviceChainFixture, &str) -> Result<(), SyncError>,
) {
    let dana = build_device_chain_fixture();
    let device = "00000000-0000-4000-8000-000000000001";
    let signer = device_signer_name(device, &"a".repeat(64)).unwrap();
    for has_verified in [false, true] {
        let dir = TempTestDir::new(name);
        let mut db = open_chacha_db(&dir, "denied.db", 0x19);
        pin_fixture_root_identity(&mut db, &dana);
        if has_verified {
            has_seen_other_devices(&mut db, dana.user_id);
        }
        let result = read(&mut db, &dana, &signer);
        if !has_verified {
            result.unwrap();
            continue;
        }
        let Err(SyncError::Keying(refusal)) = result else {
            panic!("{result:?}");
        };
        let rollback = KeyingRefusalKind::Verification(KeyingVerificationCode::Rollback);
        assert_eq!(refusal.kind, rollback, "{refusal:?}");
    }
}

#[test]
fn a_denied_signer_of_a_folder_is_refused_if_the_devices_are_known() {
    denies_dana("denied-folder-signer", |db, dana, signer| {
        let folder = json!({ "path": [{ "event": { "event": {
            "signerUserId": dana.user_id,
            "signerDeviceId": signer,
            "signerKeyFingerprint": "b".repeat(64),
        } } }] });
        let mut http = ScriptedHttp::new(vec![json_resp(404, &json!({ "error": "not found" }))]);
        let clock = FixedClock(100_000);
        let mut client = authed_client(&mut http, &clock);
        let mut signers = WriterKeyMap::default();
        let read = warm_missing_projection_device_signers(
            db,
            &mut client,
            ProjectionWireSlice::from_refs(&[&folder]),
            None,
            &mut signers,
            NOW,
        );
        assert!(signers.is_empty());
        assert_eq!(http.seen.len(), 1);
        read
    });
}

#[test]
fn a_denied_signer_of_a_policy_is_refused_if_the_devices_are_known() {
    denies_dana("denied-policy-signer", |db, dana, signer| {
        let entry = json!({ "state": {
            "signerUserId": dana.user_id,
            "signerDeviceId": signer,
            "signerUserKeyFingerprint": "b".repeat(64),
        } });
        let page = VerifiedPageSlice {
            entries: vec![entry],
            next_after_version: None,
            current_state: Value::Null,
            current_projection: Value::Null,
            current_grants: Value::Null,
            current_payload: None,
            current_member_envelopes: None,
        };
        let (mut signers, mut held, mut warmed) = (vec![], vec![], StringSet::new());
        let walk = HistoryWalkState::new();
        let mut warmup = SignerWarmup::begin(
            db,
            &SignerWarmupInput {
                api_origin: ORIGIN,
                organization_id: "org-1",
                walk: &walk,
                held: &held,
                warmed_users: &warmed,
                external_authority: None,
                transparency_manifest: None,
            },
            page,
            &mut signers,
        );
        let mut answer = None;
        for asks in [true, false] {
            let read = warmup.step(
                db,
                VerifiedReadCall {
                    api_origin: ORIGIN,
                    now_iso: NOW,
                    incoming: answer.take(),
                    tape: None,
                },
                &mut signers,
                &mut held,
                &mut warmed,
            )?;
            assert_eq!(matches!(read, VerifiedReadProgress::Get(_)), asks);
            answer = Some(Err(SyncError::http_status(
                404,
                None,
                "not found".to_owned(),
                None,
                None,
            )));
        }
        assert!(signers.is_empty() && held.is_empty());
        Ok(())
    });
}

fn signer_warmup_page(user_id: &str) -> VerifiedPageSlice {
    VerifiedPageSlice {
        entries: vec![json!({ "state": {
            "signerUserId": user_id,
            "signerDeviceId": "root",
            "signerUserKeyFingerprint": "b".repeat(64),
            "previousStateHash": "h0",
        } })],
        next_after_version: None,
        current_state: Value::Null,
        current_projection: Value::Null,
        current_grants: Value::Null,
        current_payload: None,
        current_member_envelopes: None,
    }
}

fn signer_warmup_prior(
    alice: &crate::sync::transparency_gate::transparency_gate_tests::IdentityProofFixture,
    bob: &crate::sync::transparency_gate::transparency_gate_tests::IdentityProofFixture,
) -> Vec<(String, Value)> {
    vec![(
        "h0".to_owned(),
        json!({
            "state": { "stateHash": "h0" },
            "projection": [
                { "userId": alice.user_id, "identityBundleFingerprint": alice.bundle_fingerprint() },
                { "userId": bob.user_id, "identityBundleFingerprint": bob.bundle_fingerprint() },
            ]
        }),
    )]
}

struct WarmupRun {
    warmup: SignerWarmup,
    signers: Vec<crate::sync::principal_sync::PrincipalPolicySignerKey>,
    held: Vec<crate::sync::named_identity::UnstoredIdentity>,
    warmed: StringSet,
}

impl WarmupRun {
    fn start(
        db: &mut NativeSqliteConnection,
        prior: &[(String, Value)],
        user_id: &str,
        manifest: tearleads_core::transparency::TransparencyTrustManifest,
    ) -> (Self, VerifiedReadProgress<()>) {
        use crate::sync::transparency_gate::transparency_gate_tests::{
            NOW_ISO as T_NOW, ORIGIN as T_ORIGIN,
        };
        let (mut signers, mut held, mut warmed) = (vec![], vec![], StringSet::new());
        let mut walk = HistoryWalkState::new();
        walk.leaf_entries = prior.to_vec();
        let mut warmup = SignerWarmup::begin(
            db,
            &SignerWarmupInput {
                api_origin: T_ORIGIN,
                organization_id: "org-1",
                walk: &walk,
                held: &held,
                warmed_users: &warmed,
                external_authority: None,
                transparency_manifest: Some(manifest),
            },
            signer_warmup_page(user_id),
            &mut signers,
        );
        let first = warmup
            .step(
                db,
                VerifiedReadCall {
                    api_origin: T_ORIGIN,
                    now_iso: T_NOW,
                    incoming: None,
                    tape: None,
                },
                &mut signers,
                &mut held,
                &mut warmed,
            )
            .unwrap();
        (
            Self {
                warmup,
                signers,
                held,
                warmed,
            },
            first,
        )
    }

    fn deliver(
        &mut self,
        db: &mut NativeSqliteConnection,
        body: Value,
    ) -> Result<VerifiedReadProgress<()>, SyncError> {
        use crate::sync::transparency_gate::transparency_gate_tests::{
            NOW_ISO as T_NOW, ORIGIN as T_ORIGIN,
        };
        self.warmup.step(
            db,
            VerifiedReadCall {
                api_origin: T_ORIGIN,
                now_iso: T_NOW,
                incoming: Some(Ok(body)),
                tape: None,
            },
            &mut self.signers,
            &mut self.held,
            &mut self.warmed,
        )
    }

    fn known_sizes(&self) -> (u64, u64) {
        let parsed = tearleads_core::transparency::parse_known_checkpoints_json(
            &self.warmup.request_headers()[0].value,
        )
        .unwrap();
        (parsed[0].seen_tree_size, parsed[0].witnessed_tree_size)
    }
}

#[test]
fn policy_history_signer_warmup_refuses_missing_transparency_proof() {
    use crate::sync::transparency_gate::transparency_gate_tests::{
        IdentityProofFixture, assert_no_incidents, setup_log,
    };

    let (mut db, mut fx, manifest, _) = setup_log(0x41);
    let alice = IdentityProofFixture::new("u-pol-alice", 0x51);
    let bob = IdentityProofFixture::new("u-pol-bob", 0x52);
    let _ = (fx.append(&alice.leaf), fx.append(&bob.leaf));
    let prior = signer_warmup_prior(&alice, &bob);

    let (mut run, p0) = WarmupRun::start(&mut db, &prior, &bob.user_id, manifest);
    assert!(
        matches!(p0, VerifiedReadProgress::Get(ref p) if p == &format!("/auth/user-identity/{}", bob.user_id))
    );
    assert_eq!(run.known_sizes(), (0, 0));
    let err = run
        .deliver(&mut db, bob.base_json)
        .expect_err("missing transparencyProof must refuse");
    assert!(matches!(err, SyncError::TransparencyProofRefused(_)));
    assert!(run.signers.is_empty() && run.held.is_empty());
    assert_no_incidents(&mut db);
}

#[test]
fn policy_history_signer_warmup_recaptures_on_concurrent_pin_advance() {
    use tearleads_core::transparency::TransparencyVerificationPolicy;

    use crate::sync::transparency_gate::transparency_gate_tests::{
        IdentityProofFixture, assert_no_incidents, now_unix, pinned_sizes, setup_log,
    };
    use crate::transparency::transparency_enforce_tests::enforce_single;
    use crate::transparency::{TransparencyLogScope, capture_expected_transparency_pins};

    let (mut db, mut fx, manifest, _) = setup_log(0x42);
    let alice = IdentityProofFixture::new("u-pol-alice", 0x53);
    let bob = IdentityProofFixture::new("u-pol-bob", 0x54);
    let (idx_a, idx_b) = (fx.append(&alice.leaf), fx.append(&bob.leaf));
    let prior = signer_warmup_prior(&alice, &bob);

    let (mut run, _) = WarmupRun::start(&mut db, &prior, &bob.user_id, manifest.clone());
    let cap =
        capture_expected_transparency_pins(&mut db, &manifest, &[TransparencyLogScope::Global])
            .unwrap();
    enforce_single(
        &mut db,
        &manifest,
        &cap,
        fx.bundle((1, 1), (0, 0), now_unix(), &[idx_a], 1),
        &alice.leaf,
        TransparencyVerificationPolicy::default(),
        now_unix(),
    )
    .unwrap();
    let retry = run
        .deliver(
            &mut db,
            bob.with_bundle(&fx.bundle((2, 2), (0, 0), now_unix(), &[idx_b], 2)),
        )
        .unwrap();
    assert!(matches!(retry, VerifiedReadProgress::Get(_)));
    assert_eq!(run.known_sizes(), (1, 1));
    let done = run
        .deliver(
            &mut db,
            bob.with_bundle(&fx.bundle((2, 2), (1, 1), now_unix(), &[idx_b], 2)),
        )
        .unwrap();
    assert!(matches!(done, VerifiedReadProgress::Done(())));
    assert_eq!(
        (run.held.len(), run.signers.len(), pinned_sizes(&mut db)),
        (1, 1, (2, 2))
    );
    assert_no_incidents(&mut db);
}

#[test]
fn policy_history_signer_warmup_detects_rollback_and_persists_incident() {
    use tearleads_client::repos::incidents::list_security_incidents;
    use tearleads_core::transparency::TransparencyVerificationPolicy;

    use crate::sync::transparency_gate::transparency_gate_tests::{
        IdentityProofFixture, now_unix, setup_log,
    };
    use crate::transparency::transparency_enforce_tests::enforce_single;
    use crate::transparency::{TransparencyLogScope, capture_expected_transparency_pins};

    let (mut db, mut fx, manifest, _) = setup_log(0x43);
    let alice = IdentityProofFixture::new("u-pol-alice", 0x55);
    let bob = IdentityProofFixture::new("u-pol-bob", 0x56);
    let (idx_a, idx_b) = (fx.append(&alice.leaf), fx.append(&bob.leaf));
    let prior = signer_warmup_prior(&alice, &bob);

    let cap =
        capture_expected_transparency_pins(&mut db, &manifest, &[TransparencyLogScope::Global])
            .unwrap();
    enforce_single(
        &mut db,
        &manifest,
        &cap,
        fx.bundle((2, 2), (0, 0), now_unix(), &[idx_b], 2),
        &bob.leaf,
        TransparencyVerificationPolicy::default(),
        now_unix(),
    )
    .unwrap();

    let (mut run, _) = WarmupRun::start(&mut db, &prior, &alice.user_id, manifest);
    let err = run
        .deliver(
            &mut db,
            alice.with_bundle(&fx.bundle((1, 1), (0, 0), now_unix(), &[idx_a], 1)),
        )
        .expect_err("rolled-back proof must refuse");
    assert!(matches!(err, SyncError::TransparencySecurityViolation(_)));
    assert!(run.held.is_empty());
    let incidents = list_security_incidents(&mut db, 100).unwrap();
    assert_eq!(
        (incidents.len(), incidents[0].code.as_str()),
        (1, "rollback")
    );
}
