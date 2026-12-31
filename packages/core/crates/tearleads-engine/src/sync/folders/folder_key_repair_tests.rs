//! Honest folders: an outdated key is renewed before something is written, and
//! nobody loses work or access because of it.
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use serde_json::{Value, json};
use tearleads_client::repos::history::list_queued_history_updates;
use tearleads_client::sync::attention::SyncRefusalCode;
use tearleads_core::canonical::{
    KeyingHashDomain, StringMap, keying_domain_hash, parse_canonical_json,
};

use crate::blobs::PureRustBulkCrypto;
use crate::sync::mutations::{
    ContainerRotationPlanInput, ContainerShareRecipient, MovePlanOutcome,
    build_container_move_plan, build_container_rekey_plan, build_container_share_plan,
    derive_container_manifest_from_state, rebase_container_writer_projection, recite_container,
};
use crate::sync::tests::sync_container_query_helpers::share_container_at;
use crate::sync::tests::sync_container_stale_projection_helpers::{NOW, folder_in, rekeyed};
use crate::sync::tests::sync_container_test_helpers::{SplitMixRng, signer_keys_for};
use crate::test_support::TestRng;

use super::FolderPublicKey;
use super::fixture::{DOCUMENT, NOTE, Removed, SUB, Served, epoch_id, last_kek, served_in};
use super::new_device_tests::share_with;
use super::new_document::extract_target_container;
use super::server_fixture::{Lane, Sent, Server};
use crate::sync::SyncError;
use crate::sync::hex_lower;
use crate::sync::runner::executor_doc_ops::build_document_create_plan_with_id;
use crate::sync::runner::executor_workflows::DocumentSyncPrefetchOptions;
use crate::sync::steps::policy::step_projection_checkpoints::accept_container_projection;
use crate::sync::transport::coordinator::SyncEngine;
use crate::sync::transport::coordinator_types::{SyncEngineConfig, classify_sync_error};
use crate::sync::trust::recipient_checkpoints::RecipientCheckpoints;

const QUERY: &str = "/containers/writer-projections/query";
const DEEP: &str = "ctr-deep";
const SECOND_FACTOR: &str = "organization_two_factor_required";

pub(super) fn create_the_note(l: &mut Lane<'_, '_>, folder: &str) -> Result<(), SyncError> {
    let exec = &mut *l.exec;
    exec.promote_local_document(
        l.db,
        l.client,
        l.rng,
        l.held,
        crate::sync::PromoteLocalDocumentParams::new("documents", NOTE, folder, NOW),
    )
    .map(drop)
}

pub(super) fn sync_the_note(l: &mut Lane<'_, '_>) -> Result<(), SyncError> {
    let mut ports = crate::sync::coordinator::SyncLanePorts::new(
        l.db,
        l.client,
        &PureRustBulkCrypto,
        l.rng,
        l.held,
    );
    l.exec
        .sync_document_with_prefetch(
            &mut ports,
            crate::sync::coordinator::DocumentSyncTarget::new("documents", NOTE, DOCUMENT, NOW),
            DocumentSyncPrefetchOptions::default(),
        )
        .map(drop)
}

/// The public key of `folder`, if something new may be encrypted for it.
fn key_of(folder: &Value) -> Result<String, SyncError> {
    let levels = |field: &str| folder[field].as_array().unwrap().clone();
    let key = FolderPublicKey::of_path(&levels("path"), &levels("containerKeks"))?;
    key.for_wrapping().map(str::to_owned)
}

/// That this device accepts `folder`, and may write there.
fn assert_usable(case: &mut Removed, label: &str, folder: &Value) {
    let signers = signer_keys_for(&[&case.world.alice, &case.world.bob]);
    let db = &mut case.world.db;
    let author = &case.world.alice.author;
    let served = crate::sync::ServedProjectionRef::from_wire(folder);
    accept_container_projection(db, served, author, &signers, &StringMap::new(), NOW)
        .unwrap_or_else(|err| panic!("{label}: {err}"));
    key_of(folder).unwrap_or_else(|err| panic!("{label}: {err}"));
}

#[test]
fn a_current_folder_costs_no_request() {
    let mut case = Removed::new();
    case.write_note(None, SUB);
    let current = folder_in(
        &mut TestRng(93),
        &case.world.current,
        SUB,
        &case.world.alice,
    );
    let server = Server::of(&[&current], None);
    let sent = case.run(case.lane(), &server, |l| create_the_note(l, SUB));
    assert_eq!(sent.steps(), [QUERY, "/documents"]);
}

/// Carol may write in `DEEP`, which is in `SUB`, but cannot open `SUB`.
fn below_a_closed_folder(case: &mut Removed) -> (Value, Value) {
    let (alice, carol) = (&case.world.alice, &case.world.carol);
    let deep = folder_in(&mut TestRng(94), &case.made_in, DEEP, alice);
    let rng = &mut SplitMixRng(0xCA01);
    let (deep, _) = share_container_at(rng, &deep, alice, carol, "write", NOW);
    let document = case.document_in(&deep);
    let deep = rebase_container_writer_projection(&deep, &case.stale).unwrap();
    let document = served_in(&document, &deep);
    (deep, document)
}

fn assert_parked(case: &mut Removed, sent: &Sent) {
    match &sent.result {
        Err(err @ SyncError::ContainerKekRepairInaccessible { container_id }) => {
            assert_eq!(container_id, SUB);
            let shown = classify_sync_error(err);
            assert_eq!(shown, Some(SyncRefusalCode::AncestorRepairInaccessible));
        }
        other => panic!("{other:?}: {:?}", sent.steps()),
    }
    let queued = list_queued_history_updates(&mut case.world.db, "documents", NOTE).unwrap();
    assert_eq!(queued.len(), 1, "the work was lost");
    let queries = |step: &&str| step.ends_with("/writer-projections/query");
    assert!(sent.steps().iter().all(queries), "{:?}", sent.steps());
}

#[test]
fn a_note_below_an_outdated_folder_that_is_closed_to_its_writer_stays_queued() {
    for document_id in [None, Some(DOCUMENT)] {
        let mut case = Removed::new();
        let (deep, document) = below_a_closed_folder(&mut case);
        case.write_note(document_id, DEEP);
        let server = Server::of(&[&deep, &case.stale], Some(&document)).closing(SUB);
        let lane = case.lane_for(&case.world.carol);
        let sent = case.run(lane, &server, |l| match document_id {
            Some(_) => sync_the_note(l),
            None => create_the_note(l, DEEP),
        });
        assert_parked(&mut case, &sent);
    }
}

/// Once somebody has renewed the folder above, Carol renews her own.
#[test]
fn a_writer_renews_the_folder_that_is_open_to_them() {
    let mut case = Removed::new();
    let (deep, _) = below_a_closed_folder(&mut case);
    case.write_note(None, DEEP);
    let renewed = rekeyed(&case.stale, &case.world.alice);
    let deep = rebase_container_writer_projection(&deep, &renewed).unwrap();
    let server = Server::of(&[&deep, &renewed], None).closing(SUB);
    let lane = case.lane_for(&case.world.carol);
    let sent = case.run(lane, &server, |l| create_the_note(l, DEEP));
    let rekey = "/containers/ctr-deep/rekey";
    assert_eq!(sent.steps(), [QUERY, rekey, QUERY, "/documents"]);
}

/// An organization that wants a second factor refuses a folder key like everything
/// else. The person hears of that, and the edit goes out by itself afterwards.
#[test]
fn an_edit_in_an_outdated_folder_waits_for_a_second_factor() {
    for at_the_rekey in [false, true] {
        let mut case = Removed::new();
        let document = served_in(&case.document_in(&case.made_in), &case.stale);
        case.write_note(Some(DOCUMENT), SUB);
        let server = || Server::of(&[&case.stale], Some(&document));
        let refusal = json!({ "code": SECOND_FACTOR, "error": "Turn it on" });
        let refusing = if at_the_rekey {
            server().refusing_rekeys(403, refusal)
        } else {
            server().closing_with(SUB, SECOND_FACTOR)
        };
        let later = server();

        let mut engine = SyncEngine::new(SyncEngineConfig {
            api_origin: "https://api.test".to_owned(),
            app_kind: "documents".to_owned(),
            user_id: "user-alice".to_owned(),
            device_id: "device-alice".to_owned(),
        });
        engine.request_document_sync(NOTE.to_owned(), DOCUMENT.to_owned());
        let waits = Some(SyncRefusalCode::TwoFactorRequired);
        let mut now_ms = 1_000;
        for (server, shown, sent_updates) in [(refusing, waits, 0), (later, None, 1)] {
            let admitted = engine.scheduler_mut().admit_next(now_ms).unwrap();
            let sent = case.run(case.lane(), &server, sync_the_note);
            let (key, token) = (&admitted.key, admitted.token);
            match &sent.result {
                Ok(()) => engine.settle_lane(key, token),
                Err(err) => engine.settle_failed_lane(key, token, now_ms, err),
            }
            assert_eq!(engine.primary_attention_code(), shown, "{:?}", sent.result);
            let bodies = sent.bodies("/sync");
            let updates = bodies.iter().map(|body| &body["outgoingUpdates"]);
            let updates: usize = updates.map(|list| list.as_array().unwrap().len()).sum();
            assert_eq!(updates, sent_updates, "{:?}", sent.steps());
            now_ms = engine.scheduler_mut().next_wakeup_ms().unwrap_or(now_ms);
        }
    }
}

#[test]
fn an_outdated_folder_can_still_be_read() {
    let mut case = Removed::new();
    let stale = case.served(Served::Honest);
    let document = served_in(&case.document_in(&case.made_in), &stale);
    case.write_note(Some(DOCUMENT), SUB);
    case.nothing_queued();
    let server = Server::of(&[&stale], Some(&document));
    let sent = case.run(case.lane(), &server, sync_the_note);
    sent.result.as_ref().unwrap();
    assert!(!sent.bodies("/sync").is_empty(), "{:?}", sent.steps());
    assert!(!sent.steps().iter().any(|step| step.ends_with("/rekey")));
}

/// `folder` after Alice signed it again under what is above it now.
fn recited(case: &mut Removed, folder: &Value) -> Value {
    let server = Server::of(&[folder], None);
    let sent = case.run(case.lane(), &server, |l| {
        let ctx = l.exec.mutation_context(NOW);
        recite_container(
            l.db,
            l.client,
            l.rng,
            crate::sync::mutations::ContainerProjectionWire::from_wire(folder),
            &ctx,
        )
        .map(drop)
    });
    let request = sent.bodies("/recite")[0];
    let event = &request["event"];
    let hash = hex_lower(&keying_domain_hash(
        KeyingHashDomain::AccessEvent,
        &parse_canonical_json(&event.to_string()).unwrap(),
    ));
    let mut out = folder.clone();
    let leaf = out["path"].as_array_mut().unwrap().last_mut().unwrap();
    let before = leaf.clone();
    let mut state = before["state"].clone();
    state["epoch"] = json!(state["epoch"].as_u64().unwrap() + 1);
    state["previousManifestHash"] = before["manifestHash"].clone();
    state["eventHash"] = json!(hash);
    let derived = derive_container_manifest_from_state(&state).unwrap();
    *leaf = json!({
        "event": { "body": request["body"], "event": event, "eventHash": hash },
        "manifest": derived.manifest,
        "manifestHash": derived.manifest_hash,
        "state": derived.state,
    });
    let level = out["containerKeks"]
        .as_array_mut()
        .unwrap()
        .last_mut()
        .unwrap();
    level["accessManifestHash"] = json!(derived.manifest_hash);
    let history = level["containerManifestHistory"].as_array_mut().unwrap();
    history.push(before);
    out
}

/// What pins the key of the folder above is the event that made the folder's own
/// key, not the last one that was signed.
#[test]
fn folders_that_changed_without_a_new_key_stay_usable() {
    let mut case = Removed::new();
    let alice = &case.world.alice;
    let below = folder_in(&mut TestRng(95), &case.world.current, SUB, alice);

    // ROOT changes, but keeps its key.
    let rng = &mut SplitMixRng(0x6A);
    let (root, _) = share_container_at(
        rng,
        &case.world.current,
        alice,
        &case.world.carol,
        "read",
        NOW,
    );
    let below = rebase_container_writer_projection(&below, &root).unwrap();
    assert_usable(&mut case, "a grant above", &below);

    let again = recited(&mut case, &below);
    assert_usable(&mut case, "signed again", &again);

    let moved = moved_to(&case, &again, &case.world.other.writer_projection);
    assert_usable(&mut case, "moved", &moved);
    let moved_again = recited(&mut case, &moved);
    assert_usable(&mut case, "moved and signed again", &moved_again);

    // Signed again after ROOT got another key: readable, but outdated.
    let next_root = rekeyed(&case.world.current, &case.world.alice);
    let behind = folder_in(
        &mut TestRng(95),
        &case.world.current,
        SUB,
        &case.world.alice,
    );
    let behind = rebase_container_writer_projection(&behind, &next_root).unwrap();
    let mut other = Removed::new();
    let behind = recited(&mut other, &behind);
    let signers = signer_keys_for(&[&other.world.alice, &other.world.bob]);
    let groups = StringMap::new();
    let (db, author) = (&mut other.world.db, &other.world.alice.author);
    accept_container_projection(
        db,
        crate::sync::ServedProjectionRef::from_wire(&behind),
        author,
        &signers,
        &groups,
        NOW,
    )
    .unwrap();
    assert_outdated("signed again", key_of(&behind), SUB);
}

/// `folder` once Alice has moved it into `target`.
pub(super) fn moved_to(case: &Removed, folder: &Value, target: &Value) -> Value {
    let alice = &case.world.alice;
    let keys = alice.caller_keys();
    let targets = StringMap::from([("alice".to_owned(), alice.target.clone())]);
    let input = ContainerRotationPlanInput {
        projection: folder,
        keyring_entries_override: None,
        author: &alice.author,
        caller_keys: &keys,
        user_targets: &targets,
        group_policies: &StringMap::new(),
        known_keks: &StringMap::new(),
        signed_at: NOW,
        checkpoints: &RecipientCheckpoints::none(),
    };
    let key_epoch = last_kek(folder)["containerKeyEpoch"].as_u64().unwrap();
    let rng = &mut SplitMixRng(0x30 + key_epoch);
    let dest = crate::sync::mutations::ContainerProjectionWire::from_wire(target);
    match build_container_move_plan(&PureRustBulkCrypto, rng, &input, dest, false).unwrap() {
        MovePlanOutcome::Plan(plan) => plan.writer_projection,
        MovePlanOutcome::AlreadyApplied(_) => panic!("already there"),
    }
}

fn assert_outdated<T: std::fmt::Debug>(label: &str, result: Result<T, SyncError>, folder: &str) {
    match result {
        Err(SyncError::ContainerKekRepairRequired { container_id }) => {
            assert_eq!(container_id, folder, "{label}");
        }
        other => panic!("{label}: {other:?}"),
    }
}

fn share_with_carol(case: &Removed, folder: &Value) -> Result<(), SyncError> {
    let (alice, carol) = (&case.world.alice, &case.world.carol);
    let recipient = ContainerShareRecipient::User {
        target: &carol.target,
        access_level: "read",
    };
    build_container_share_plan(
        &PureRustBulkCrypto,
        &mut SplitMixRng(0x51),
        &crate::sync::mutations::ContainerSharePlanInput {
            projection: crate::sync::mutations::ContainerProjectionWire::from_wire(folder),
            recipient: &recipient,
            author: &alice.author,
            caller_keys: &alice.caller_keys(),
            group_policies: &StringMap::new(),
            checkpoints: &RecipientCheckpoints::none(),
            known_keks: &StringMap::new(),
            signed_at: NOW,
        },
    )
    .map(drop)
}

/// Each plan refuses by itself, also if its caller forgot the renewal.
#[test]
fn no_plan_encrypts_for_an_outdated_folder() {
    let case = Removed::new();
    let alice = &case.world.alice;
    let target = extract_target_container(&case.stale).unwrap();
    let rng = &mut SplitMixRng(0x11);
    let note = build_document_create_plan_with_id(rng, &alice.author, SUB, &target, None, NOW);
    assert_outdated("new note", note.map(drop), SUB);

    let deep = folder_in(&mut TestRng(96), &case.made_in, DEEP, alice);
    let deep = rebase_container_writer_projection(&deep, &case.stale).unwrap();
    let keys = alice.caller_keys();
    let targets = StringMap::from([("alice".to_owned(), alice.target.clone())]);
    let rekey = build_container_rekey_plan(
        &PureRustBulkCrypto,
        rng,
        &ContainerRotationPlanInput {
            projection: &deep,
            keyring_entries_override: None,
            author: &alice.author,
            caller_keys: &keys,
            user_targets: &targets,
            group_policies: &StringMap::new(),
            known_keks: &StringMap::new(),
            signed_at: NOW,
            checkpoints: &RecipientCheckpoints::none(),
        },
    );
    assert_outdated("rekey", rekey.map(drop), SUB);
    assert_outdated("first grant", share_with_carol(&case, &case.stale), SUB);
}

/// Somebody who could open the folder before gets nothing new by a further grant,
/// and nobody may be kept from giving it.
#[test]
fn only_the_first_grant_needs_a_current_path() {
    let mut case = Removed::shared_since();
    share_with_carol(&case, &case.stale).unwrap();

    case = Removed::new();
    let server = Server::of(&[&case.stale], None);
    let (stale, carol) = (case.stale.clone(), case.world.carol.target.clone());
    let sent = case.run(case.lane(), &server, |l| share_with(l, SUB, stale, &carol));
    let (rekey, share) = ("/containers/ctr-sub/rekey", "/containers/ctr-sub/share");
    assert_eq!(sent.steps(), [rekey, QUERY, share]);
    let shared = &sent.bodies("/share")[0]["keyEpoch"]["id"];
    let now = epoch_id(last_kek(&server.folder(&json!(SUB))));
    assert!(shared.is_null() || *shared == json!(now));
}

/// Whoever shares a folder that somebody was given directly may not open the one above:
/// then the server decides. A missing second factor is no such case, and it would
/// refuse the share as well.
#[test]
fn a_further_grant_below_a_closed_folder_is_sent_unless_a_second_factor_is_missing() {
    let share = "/containers/ctr-deep/share";
    for at_the_rekey in [false, true] {
        for code in ["forbidden", SECOND_FACTOR] {
            let mut case = Removed::new();
            let (deep, _) = below_a_closed_folder(&mut case);
            let server = Server::of(&[&deep, &case.stale], None);
            let server = if at_the_rekey {
                server.refusing_rekeys(403, json!({ "code": code, "error": "refused" }))
            } else {
                server.closing_with(SUB, code)
            };
            let bob = case.world.bob.target.clone();
            let sent = case.run(case.lane(), &server, |l| share_with(l, DEEP, deep, &bob));
            let was_sent = sent.steps().contains(&share);
            assert_eq!(was_sent, code == "forbidden", "{code}: {:?}", sent.steps());
            let shown = sent.result.as_ref().err().map(classify_sync_error);
            let expected = Some(Some(SyncRefusalCode::TwoFactorRequired));
            let expected = expected.filter(|_| code == SECOND_FACTOR);
            assert_eq!(shown, expected, "{:?}", sent.result);
        }
    }
}
