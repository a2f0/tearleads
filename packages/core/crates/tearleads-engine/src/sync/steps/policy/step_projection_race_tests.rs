//! A projection answer that another operation overtook is fetched again, and
//! only an answer with no such excuse is reported as a rollback.

#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use serde_json::json;
use tearleads_client::ports::{HttpRequest, SqlQuery, StoragePort};
use tearleads_client::repos::RepoError;
use tearleads_client::repos::checkpoints::{
    AccessManifestCheckpoint, advance_access_manifest_checkpoint,
};
use tearleads_client::repos::incidents::list_security_incidents;
use tearleads_client::schema::ensure_full_database_schema;
use tearleads_core::canonical::{StringMap, StringSet};
use tearleads_core::hash::sha256_bytes;
use tearleads_sqlite::NativeSqliteConnection;

use crate::blobs::PureRustBulkCrypto;
use crate::sync::SyncError;
use crate::sync::documents::document_sync_types::WriterKeyIdentity;
use crate::sync::hex_lower;
use crate::sync::mutations::ack_verify::parse_and_verify_container_rotation_ack;
use crate::sync::mutations::{ContainerRotationPlanInput, build_container_rekey_plan};
use crate::sync::proj::projections_wire::HeldProjectionCitations;
use crate::sync::recipient_checkpoints::RecipientCheckpoints;
use crate::sync::runner::executor::DefaultSyncLaneExecutor;
use crate::sync::runner::executor_peer_warmup::PeerChainWarmupStep;
use crate::sync::steps::policy::step_projection::FetchVerifiedProjectionStep;
use crate::sync::steps::repair::step_repair_carried::commit_rotation_ack;
use crate::sync::steps::step_http::{
    ConcreteStepPorts, StepHttpEnv, StepRuntimeDeps, SyncStepProgress,
};
use crate::sync::steps::step_machine_repair_fixture::{
    TestActor, build_stale_ancestor_repair_sequence,
};
use crate::sync::tests::sync_container_test_helpers::{
    UserActor, ack_from_mutation_request, make_root_plan,
};
use crate::sync::tests::sync_device_chain_tests::{
    DeviceChainFixture, build_device_chain_fixture, pin_fixture_root_identity,
};
use crate::sync::tests::sync_transport_tests::json_resp;
use crate::sync::transport::verified_read::{MAX_VERIFIED_READ_RESTARTS, is_rollback_refusal};
use crate::test_support::TestRng;

const ORIGIN: &str = "https://api.tearleads.test";
const ORG_ID: &str = "11111111-2222-4333-8444-555555555555";
const USER_ID: &str = "44444444-5555-4666-8777-888888888888";
const DEVICE_ID: &str = "55555555-6666-4777-8888-999999999999";
const DOCUMENT_ID: &str = "33333333-4444-4555-8666-777777777777";

type Deps<'a> =
    StepRuntimeDeps<'a, ConcreteStepPorts<NativeSqliteConnection, PureRustBulkCrypto, TestRng>>;

struct Fetch {
    storage: NativeSqliteConnection,
    exec: DefaultSyncLaneExecutor,
    held: HeldProjectionCitations,
    rng: TestRng,
    step: FetchVerifiedProjectionStep,
    warmed_users: StringSet,
    answer: serde_json::Value,
}

impl Fetch {
    fn new() -> Self {
        let mut storage = NativeSqliteConnection::open_memory().unwrap();
        ensure_full_database_schema(&mut storage, 1_775_044_800_000).unwrap();
        let actor = TestActor::new(41, ORG_ID, USER_ID, DEVICE_ID);
        let mut rng = TestRng(11);
        let seq =
            build_stale_ancestor_repair_sequence(&mut rng, &actor, ORG_ID, DOCUMENT_ID, false);
        let mut exec =
            DefaultSyncLaneExecutor::new(actor.author.clone(), actor.caller_keys, "documents", 77);
        exec.register_trusted_signer_key(
            WriterKeyIdentity::new(USER_ID, DEVICE_ID, &actor.signer_fp),
            actor.author.signer_public_key.clone(),
        )
        .unwrap();
        Self {
            storage,
            exec,
            held: HeldProjectionCitations::default(),
            rng,
            step: FetchVerifiedProjectionStep::document(DOCUMENT_ID),
            warmed_users: StringSet::new(),
            answer: seq.doc_batches[0].clone(),
        }
    }

    /// The answer names the user of `fx` as its signer, whose two states were verified.
    fn signed_by_known(fx: &DeviceChainFixture) -> Self {
        let mut fetch = Self::new();
        pin_fixture_root_identity(&mut fetch.storage, fx);
        let devices = json!({
            "head": { "userId": fx.user_id, "version": 2, "stateHash": fx.hash2 },
            "links": [fx.link1, fx.link2],
        });
        let mut first =
            PeerChainWarmupStep::new_in(None, vec![fx.user_id.to_owned()], &StringSet::new());
        for incoming in [None, Some(Ok(json_resp(200, &devices)))] {
            let _ = fetch
                .run(|deps, _, _| first.step(deps, incoming, &mut StringSet::new()))
                .unwrap();
        }
        let signed = fetch.answer.to_string().replace(USER_ID, fx.user_id);
        fetch.answer = serde_json::from_str(&signed).unwrap();
        fetch
    }

    /// Runs one step, answering the request in flight if there is one.
    fn step(&mut self, answer: bool) -> Result<Option<HttpRequest>, SyncError> {
        let incoming = answer.then(|| Ok(json_resp(200, &self.answer)));
        let progress = self.run(|deps, step, warmed| step.step(deps, incoming, warmed))?;
        match progress {
            SyncStepProgress::NeedHttp(request) => Ok(Some(request)),
            SyncStepProgress::Done(_) => Ok(None),
        }
    }

    fn run<T>(
        &mut self,
        body: impl FnOnce(&mut Deps<'_>, &mut FetchVerifiedProjectionStep, &mut StringSet) -> T,
    ) -> T {
        let mut deps = Deps {
            exec: &mut self.exec,
            storage: &mut self.storage,
            blob_store: None,
            crypto: &PureRustBulkCrypto,
            rng: &mut self.rng,
            held_citations: &mut self.held,
            editing_sessions: None,
            env: StepHttpEnv {
                api_origin: ORIGIN,
                bearer_token: Some("tok-1"),
                now_ms: 1_775_044_800_000,
                now_iso: "2026-04-07T00:00:05.000Z",
            },
        };
        body(&mut deps, &mut self.step, &mut self.warmed_users)
    }

    /// Moves the document's checkpoint past the answer.
    fn move_checkpoint(&mut self) {
        advance_access_manifest_checkpoint(
            &mut self.storage,
            &AccessManifestCheckpoint {
                object_kind: "document".to_owned(),
                organization_id: ORG_ID.to_owned(),
                object_id: DOCUMENT_ID.to_owned(),
                epoch: 1_000,
                manifest_hash: "e".repeat(64),
                updated_at: "2026-04-07T00:00:04.000Z".to_owned(),
            },
        )
        .unwrap();
    }

    fn incidents(&mut self) -> usize {
        list_security_incidents(&mut self.storage, 10)
            .unwrap()
            .len()
    }
}

#[test]
fn an_overtaken_answer_is_fetched_again_before_it_counts_as_a_rollback() {
    let mut fetch = Fetch::new();
    assert!(fetch.step(false).unwrap().is_some());
    fetch.warmed_users.insert("peer-read-before".to_owned());
    fetch.move_checkpoint();
    fetch.exec.note_trust_commit();

    let again = fetch.step(true).unwrap().expect("queries again");
    assert!(fetch.warmed_users.is_empty(), "peers are read again too");
    assert!(again.url.ends_with("/documents/writer-projections/query"));
    assert_eq!(fetch.incidents(), 0);

    // The second request went out after the checkpoint moved.
    let refused = fetch.step(true).unwrap_err();
    assert!(is_rollback_refusal(&refused), "{refused}");
    assert_eq!(fetch.incidents(), 1);
}

#[test]
fn an_answer_older_than_the_checkpoint_it_was_asked_under_is_a_rollback() {
    let mut fetch = Fetch::new();
    fetch.move_checkpoint();
    fetch.exec.note_trust_commit();
    assert!(fetch.step(false).unwrap().is_some());
    let refused = fetch.step(true).unwrap_err();
    assert!(is_rollback_refusal(&refused), "{refused}");
    assert_eq!(fetch.incidents(), 1);
}

#[test]
fn a_retry_without_citations_is_judged_by_when_it_was_sent() {
    let mut fetch = Fetch::new();
    fetch.held.insert_served_bundle(serde_json::json!({
        "manifestHash": "c".repeat(64), "manifest": {}, "event": {},
    }));
    assert!(fetch.step(false).unwrap().is_some());
    fetch.move_checkpoint();
    fetch.exec.note_trust_commit();

    // An answer that the citations cannot complete is asked for again in full.
    let answer = std::mem::replace(&mut fetch.answer, serde_json::json!({}));
    assert!(fetch.step(true).unwrap().is_some());
    fetch.answer = answer;
    let refused = fetch.step(true).unwrap_err();
    assert!(is_rollback_refusal(&refused), "{refused}");
    assert_eq!(fetch.incidents(), 1);
}

#[test]
fn an_answer_overtaken_twice_is_refused_instead_of_fetched_forever() {
    let mut fetch = Fetch::new();
    assert!(fetch.step(false).unwrap().is_some());
    fetch.move_checkpoint();
    fetch.exec.note_trust_commit();
    assert!(fetch.step(true).unwrap().is_some());
    fetch.exec.note_trust_commit();
    let refused = fetch.step(true).unwrap_err();
    assert!(is_rollback_refusal(&refused), "{refused}");
    assert_eq!(fetch.incidents(), 1);
}

#[test]
fn an_acknowledged_ancestor_rekey_counts_as_a_trust_commit() {
    let mut fetch = Fetch::new();
    let alice = UserActor::new(&mut fetch.rng, ORG_ID, "alice", "dev-a");
    let root = make_root_plan(&mut fetch.rng, ORG_ID, "ctr-root", &alice);
    let caller_keys = alice.caller_keys();
    let mut user_targets = StringMap::new();
    user_targets.insert("alice".to_owned(), alice.target.clone());
    let plan = build_container_rekey_plan(
        &PureRustBulkCrypto,
        &mut fetch.rng,
        &ContainerRotationPlanInput {
            projection: &root.writer_projection,
            keyring_entries_override: None,
            author: &alice.author,
            caller_keys: &caller_keys,
            user_targets: &user_targets,
            group_policies: &StringMap::new(),
            known_keks: &StringMap::new(),
            signed_at: "2026-04-01T00:00:00.000Z",
            checkpoints: &RecipientCheckpoints::none(),
        },
    )
    .unwrap();
    let previous = &root.writer_projection["path"][0]["state"];
    let answer = ack_from_mutation_request(&plan.request, Some(previous), None, None, None);
    let ack = parse_and_verify_container_rotation_ack(
        &plan.head,
        &[],
        crate::sync::mutations::ContainerMutationAckWire::from_wire(&answer),
    )
    .unwrap();

    let before = fetch.exec.trust_commit_epoch();
    fetch
        .run(|deps, _, _| commit_rotation_ack(deps, &plan, &[], &ack))
        .unwrap();
    assert_ne!(fetch.exec.trust_commit_epoch(), before);
}

#[test]
fn a_peer_chain_that_moved_meanwhile_is_read_again() {
    let mut fetch = Fetch::new();
    let fx = build_device_chain_fixture();
    pin_fixture_root_identity(&mut fetch.storage, &fx);
    let older = json!({
        "head": { "userId": fx.user_id, "version": 1, "stateHash": fx.hash1 },
        "links": [fx.link1],
    });
    let newer = json!({
        "head": { "userId": fx.user_id, "version": 2, "stateHash": fx.hash2 },
        "links": [fx.link1, fx.link2],
    });
    let warmup =
        || PeerChainWarmupStep::new_in(None, vec![fx.user_id.to_owned()], &StringSet::new());
    let mut step = |warmup: &mut PeerChainWarmupStep, answer: Option<&serde_json::Value>| {
        let incoming = answer.map(|body| Ok(json_resp(200, body)));
        let progress = fetch.run(|deps, _, _| warmup.step(deps, incoming, &mut StringSet::new()));
        matches!(progress.unwrap(), SyncStepProgress::Done(()))
    };

    // Two operations read the chain, and the one that asked first answers last.
    let (mut slow, mut fast) = (warmup(), warmup());
    assert!(!step(&mut slow, None));
    assert!(!step(&mut fast, None));
    assert!(step(&mut fast, Some(&newer)));
    assert!(!step(&mut slow, Some(&older)), "asks again");
    assert!(step(&mut slow, Some(&newer)));
    assert_eq!(fetch.exec.trust_commit_epoch(), 2);
}

/// The folder is signed by somebody whose devices this device has verified further than the
/// server shows them now. After a restart it reads the whole list again, and otherwise only
/// what is new.
#[test]
fn an_older_history_of_a_signer_is_recorded_once_it_is_not_asked_for_again() {
    let fx = build_device_chain_fixture();
    let head = json!({ "userId": fx.user_id, "version": 1, "stateHash": fx.hash1 });
    for (is_restarted, is_overtaken, head) in [
        (false, false, &head),
        (false, false, &json!(null)),
        (false, true, &head),
        (true, false, &head),
        (true, true, &head),
    ] {
        let older = json!({
            "head": head,
            "links": if is_restarted { vec![&fx.link1] } else { Vec::new() },
        });
        let mut fetch = Fetch::signed_by_known(&fx);
        if is_restarted {
            fetch.exec = Fetch::new().exec;
        }
        let read_signer = |fetch: &mut Fetch| {
            let request = fetch.step(true).unwrap().expect("reads the signer");
            assert!(request.url.contains(fx.user_id), "{}", request.url);
        };
        let answer_older = |fetch: &mut Fetch| {
            let incoming = Some(Ok(json_resp(200, &older)));
            fetch.run(|deps, step, warmed| step.step(deps, incoming, warmed))
        };
        assert!(fetch.step(false).unwrap().is_some());
        read_signer(&mut fetch);
        if is_overtaken {
            fetch.exec.note_trust_commit();
            let again = answer_older(&mut fetch).unwrap();
            assert!(matches!(again, SyncStepProgress::NeedHttp(_)));
            assert_eq!(fetch.incidents(), 0);
            read_signer(&mut fetch);
        }
        let refused = answer_older(&mut fetch).unwrap_err();
        assert!(is_rollback_refusal(&refused), "{refused}");
        let incidents = list_security_incidents(&mut fetch.storage, 10).unwrap();
        let [incident] = incidents.as_slice() else {
            panic!("{incidents:?}");
        };
        assert_eq!(incident.code, "rollback");
        assert_eq!(incident.object_id.as_deref(), Some(fx.user_id));
    }
}

/// Another operation reads on before each of the answers is in, so an honest server may have
/// given all of them before it had more.
#[test]
fn an_older_history_has_an_excuse_while_another_operation_reads_on() {
    let fx = build_device_chain_fixture();
    let older = json!({
        "head": { "userId": fx.user_id, "version": 1, "stateHash": fx.hash1 },
        "links": [fx.link1],
    });
    let mut fetch = Fetch::signed_by_known(&fx);
    fetch.exec = Fetch::new().exec;
    assert!(fetch.step(false).unwrap().is_some());
    assert!(fetch.step(true).unwrap().is_some());
    let read_on = SqlQuery {
        sql: "UPDATE user_device_chain_checkpoints SET version = version + 1".to_owned(),
        bindings: Vec::new(),
    };
    for attempt in 0..=MAX_VERIFIED_READ_RESTARTS {
        let _ = fetch.storage.exec(&read_on).unwrap();
        let incoming = Some(Ok(json_resp(200, &older)));
        let answered = fetch.run(|deps, step, warmed| step.step(deps, incoming, warmed));
        if attempt < MAX_VERIFIED_READ_RESTARTS {
            let is_asked_again = matches!(answered, Ok(SyncStepProgress::NeedHttp(_)));
            assert!(is_asked_again, "{attempt}");
        } else {
            let refused = answered.unwrap_err();
            // Not the server's fault for certain, so it stays an error of the storage.
            let is_storage_error =
                matches!(refused, SyncError::Repo(RepoError::RollbackDetected(_)));
            assert!(is_storage_error, "{refused}");
        }
    }
    assert_eq!(fetch.incidents(), 0);
}

#[test]
fn a_peer_without_a_chain_still_signs_with_the_root_key() {
    let fx = build_device_chain_fixture();
    let root = hex_lower(&sha256_bytes(&fx.root_sign_pk));
    let no_links = json!({ "head": null, "links": [] });
    for (status, body) in [(404, json!({ "error": "none" })), (200, no_links)] {
        let mut fetch = Fetch::new();
        pin_fixture_root_identity(&mut fetch.storage, &fx);
        let mut warmup =
            PeerChainWarmupStep::new_in(None, vec![fx.user_id.to_owned()], &StringSet::new());
        for incoming in [None, Some(Ok(json_resp(status, &body)))] {
            let done = incoming.is_some();
            let progress = fetch
                .run(|deps, _, _| warmup.step(deps, incoming, &mut StringSet::new()))
                .unwrap();
            assert_eq!(matches!(progress, SyncStepProgress::Done(())), done);
        }
        let signer = WriterKeyIdentity::new(fx.user_id, "root", &root);
        assert!(fetch.exec.signer_public_keys.contains_key(&signer));
    }
}

/// Whoever is read for one folder is all needed for it, and nobody is kept for a later pass.
#[test]
fn a_folder_with_many_signers_reads_all_of_them() {
    let people = Vec::from_iter((0..100).map(|number| format!("user-{number}")));
    let nobody = StringSet::new();
    let warmups = [
        (
            PeerChainWarmupStep::new_in(None, people.clone(), &nobody),
            64,
        ),
        (
            PeerChainWarmupStep::of_all_in(None, people, &nobody).holding(),
            100,
        ),
    ];
    for (mut warmup, expected) in warmups {
        let mut fetch = Fetch::new();
        let mut asked = 0;
        let mut attempted = StringSet::new();
        loop {
            let answer = json_resp(404, &json!({ "error": "User not found" }));
            let incoming = (asked > 0).then_some(Ok(answer));
            let progress = fetch.run(|deps, _, _| warmup.step(deps, incoming, &mut attempted));
            if matches!(progress.unwrap(), SyncStepProgress::Done(())) {
                break;
            }
            asked += 1;
        }
        assert_eq!(asked, expected);
    }
}
