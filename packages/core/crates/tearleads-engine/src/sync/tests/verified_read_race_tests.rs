//! Verified reads that another operation overtakes between two requests.

#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use serde_json::{Value, json};
use tearleads_client::ports::StoragePort;
use tearleads_client::repos::checkpoints::advance_principal_policy_checkpoint;

use super::sync_device_chain_tests::{
    DeviceChainFixture, build_device_chain_fixture, pin_fixture_root_identity,
};
use crate::admin::policy_history::{PolicyHistoryRead, PolicyHistoryReadStep, PolicyHistorySource};
use crate::admin::policy_types::SignedPrincipalPolicyOutput;
use crate::admin::tests::admin_policy_history_tests::{
    ALICE, BOB, GROUP_ID, ORG_ID, build_three_version_group_chain, chain_entry, wire_state,
};
use crate::admin::tests::admin_policy_tests::TestIdentityKeys;
use crate::auth::DeviceChainReadStep;
use crate::sync::SyncError;
use crate::sync::device_chain_step::{DeviceChainSyncStep, DeviceChainTarget};
use crate::sync::principal_sync::PrincipalPolicySignerKey;
use crate::sync::verified_read::{VerifiedReadProgress, VerifiedReadStep, is_rollback_refusal};
use crate::test_support::{TempTestDir, TestRng, open_chacha_db};

const ORIGIN: &str = "https://api.tearleads.test";
const NOW: &str = "2026-06-03T00:00:00.000Z";

/// Runs one step. Returns the output once the read is done.
fn advance<M: VerifiedReadStep, S: StoragePort>(
    read: &mut M,
    storage: &mut S,
    answer: Option<&Value>,
) -> Result<Option<M::Output>, SyncError> {
    match read.step(storage, ORIGIN, NOW, answer.cloned().map(Ok))? {
        VerifiedReadProgress::Get(path) => {
            assert!(path.starts_with("/auth/device-states/"), "{path}");
            Ok(None)
        }
        VerifiedReadProgress::Done(output) => Ok(Some(output)),
    }
}

fn answers(fx: &DeviceChainFixture) -> (Value, Value) {
    (
        json!({
            "head": { "userId": fx.user_id, "version": 1, "stateHash": fx.hash1 },
            "links": [fx.link1]
        }),
        json!({
            "head": { "userId": fx.user_id, "version": 2, "stateHash": fx.hash2 },
            "links": [fx.link1, fx.link2]
        }),
    )
}

/// Overtakes one read with another, then checks that a later stale answer is
/// still refused.
fn overtaken_read_starts_over<M: VerifiedReadStep>(
    name: &str,
    read: impl Fn(&DeviceChainFixture) -> M,
    version: impl Fn(&M::Output) -> i64,
) {
    let fx = build_device_chain_fixture();
    let (older, newer) = answers(&fx);
    let dir = TempTestDir::new(name);
    let mut db = open_chacha_db(&dir, "db", 0x18);
    pin_fixture_root_identity(&mut db, &fx);

    let mut slow = read(&fx);
    assert!(advance(&mut slow, &mut db, None).unwrap().is_none());
    let mut fast = read(&fx);
    assert!(advance(&mut fast, &mut db, None).unwrap().is_none());
    let done = advance(&mut fast, &mut db, Some(&newer)).unwrap().unwrap();
    assert_eq!(version(&done), 2);

    assert!(
        advance(&mut slow, &mut db, Some(&older)).unwrap().is_none(),
        "an overtaken read asks again"
    );
    let done = advance(&mut slow, &mut db, Some(&newer)).unwrap().unwrap();
    assert_eq!(version(&done), 2);

    let mut refused = read(&fx);
    assert!(advance(&mut refused, &mut db, None).unwrap().is_none());
    let Err(err) = advance(&mut refused, &mut db, Some(&older)) else {
        panic!("a stale answer to an undisturbed read is a rollback");
    };
    assert!(is_rollback_refusal(&err), "{err}");
}

#[test]
fn overtaken_device_chain_snapshot_starts_over() {
    overtaken_read_starts_over(
        "race-snapshot",
        |fx| DeviceChainReadStep::pinned(fx.user_id, &fx.root_sign_pk, &fx.root_rec_pk),
        |snapshot| snapshot.as_ref().unwrap().checkpoint.version,
    );
}

#[test]
fn overtaken_device_chain_sync_starts_over() {
    overtaken_read_starts_over(
        "race-chain",
        |fx| {
            DeviceChainSyncStep::new(DeviceChainTarget {
                organization_id: None,
                user_id: fx.user_id.to_owned(),
                root_signing_public_key: fx.root_sign_pk.clone(),
                root_recovery_public_key: fx.root_rec_pk.clone(),
                starting_chain: None,
            })
        },
        |synced| synced.checkpoint.version,
    );
}

/// Answers of the policy endpoint for a group at each version of its history.
fn policy_answer(chain: &[&SignedPrincipalPolicyOutput]) -> Value {
    let (head, previous) = chain.split_last().unwrap();
    json!({
        "currentState": wire_state(head),
        "currentProjection": head.request_json["projection"],
        "currentGrants": head.request_json["grants"],
        "previousStates": previous.iter().map(|out| chain_entry(out)).collect::<Vec<_>>(),
        "historyPage": { "afterVersion": 0, "nextAfterVersion": Value::Null },
    })
}

fn three_versions() -> (TestIdentityKeys, [SignedPrincipalPolicyOutput; 3]) {
    let mut rng = TestRng(51);
    let alice = TestIdentityKeys::generate(&mut rng, ALICE);
    let bob = TestIdentityKeys::generate(&mut rng, BOB);
    let (g1, g2, g3) = build_three_version_group_chain(&mut rng, &alice, &bob);
    (alice, [g1, g2, g3])
}

fn policy_read(alice: &TestIdentityKeys) -> PolicyHistoryReadStep {
    PolicyHistoryReadStep::new(PolicyHistoryRead {
        organization_id: ORG_ID.to_owned(),
        principal_type: "group".to_owned(),
        principal_id: GROUP_ID.to_owned(),
        source: PolicyHistorySource::Principal {
            pinned_state_hash: None,
            stage_id: None,
        },
        signers: vec![PrincipalPolicySignerKey {
            user_id: ALICE.to_owned(),
            signing_key_fingerprint: alice.dsa_fp.clone(),
            signing_public_key: alice.dsa_pk.clone(),
        }],
        external_authority: None,
        expected_references: Vec::new(),
        now_epoch_ms: 1_765_000_000_000,
    })
}

#[test]
fn overtaken_policy_history_starts_over() {
    let dir = TempTestDir::new("race-policy");
    let mut db = open_chacha_db(&dir, "db", 0x18);
    let (alice, [g1, g2, g3]) = three_versions();
    let older = policy_answer(&[&g1, &g2]);
    let newer = policy_answer(&[&g1, &g2, &g3]);
    let read = || policy_read(&alice);
    let mut step = |read: &mut PolicyHistoryReadStep, answer: Option<&Value>| {
        read.step(&mut db, ORIGIN, NOW, answer.cloned().map(Ok))
    };

    let (mut slow, mut fast, mut stale) = (read(), read(), read());
    for started in [&mut slow, &mut fast] {
        assert!(matches!(
            step(started, None),
            Ok(VerifiedReadProgress::Get(_))
        ));
    }
    let done = step(&mut fast, Some(&newer)).unwrap();
    assert!(matches!(done, VerifiedReadProgress::Done(summary) if summary.head == g3.head));

    let again = step(&mut slow, Some(&older)).unwrap();
    assert!(matches!(again, VerifiedReadProgress::Get(_)));
    let done = step(&mut slow, Some(&newer)).unwrap();
    assert!(matches!(done, VerifiedReadProgress::Done(summary) if summary.head == g3.head));

    assert!(step(&mut stale, None).is_ok());
    let refused = step(&mut stale, Some(&older)).unwrap_err();
    assert!(is_rollback_refusal(&refused), "{refused}");
}

#[test]
fn policy_history_never_settles_against_a_checkpoint_it_did_not_check() {
    let dir = TempTestDir::new("race-policy-restless");
    let mut db = open_chacha_db(&dir, "db", 0x18);
    let (alice, [g1, g2, g3]) = three_versions();
    let answer = policy_answer(&[&g1, &g2, &g3]);
    let mut read = policy_read(&alice);
    assert!(read.step(&mut db, ORIGIN, NOW, None).is_ok());

    // The checkpoint moves during the first walk and both repeats.
    let mut outcome = None;
    for (version, moved) in [(1, &g1), (2, &g2), (3, &g3)] {
        advance_principal_policy_checkpoint(
            &mut db,
            "group",
            GROUP_ID,
            ORG_ID,
            version,
            &moved.head.state_hash,
            NOW,
        )
        .unwrap();
        outcome = Some(read.step(&mut db, ORIGIN, NOW, Some(Ok(answer.clone()))));
    }
    let Some(Err(err)) = outcome else {
        panic!("a history checked against an older checkpoint must not settle");
    };
    assert!(err.to_string().contains("kept changing"), "{err}");
}
