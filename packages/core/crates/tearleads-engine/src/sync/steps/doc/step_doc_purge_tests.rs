//! A note that somebody else has deleted goes from this device too, whatever it
//! has missed in the meantime.
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use tearleads_client::ports::{HttpRequest, SqlQuery, SqlValue, StoragePort as _};
use tearleads_client::repos::documents::{
    DocumentSyncFailure, get_document, get_document_projection,
};
use tearleads_client::repos::history::has_queued_history_updates;
use tearleads_core::canonical::{StringMap, StringSet};
use tearleads_core::hash::sha256_bytes;

use crate::admin::tests::admin_roster_vouching_fixtures::ORG_ID as ORG;
use crate::backup::prepared_file::PreparedFile;
use crate::editing::{
    DocumentSessionCommitMode, DocumentSessionEdit, DocumentSessionManager,
    DocumentSessionWriteAccess, OpenDocumentSessionOptions,
};
use crate::materializer::ProjectionSliceChanges;
use crate::sync::tests::sync_container_test_helpers::{DynamicMockHttp, authed_mock_client};
use crate::sync::tests::sync_transport_tests::json_resp;
use crate::test_support::{FixedClock, TestRng};

use crate::sync::deletions::purge::{DocumentId, OrganizationId};
use crate::sync::deletions::purge_claim::fetch_and_commit_claim;
use crate::sync::deletions::purge_types::FetchPurgeClaimContext;
use crate::sync::deletions::purge_world::{
    ALICE_, CAROL_, DAVE_, DEEP, OLD, Person, SUB, TRASH, World, WorldPorts, forge_signature,
};
use crate::sync::documents::document_sync_types::WriterKeyIdentity;
use crate::sync::keys::content_key_signer_fixture::DOC;
use crate::sync::steps::doc::step_doc_purge::RecoverDocumentPurgeStep;
use crate::sync::steps::doc::step_doc_purge_kept_tests::forget;
use crate::sync::steps::step_http::StepRuntimeDeps;
use crate::sync::{SyncError, WriterKeyMap, hex_lower};

use crate::sync::deletions::purge_world_people::{people_and_team, remove_carol};

const POLICY: &str = "/policy";
const FOLDERS: &str = "/containers/writer-projections/query";

/// This device has synced the note in [`OLD`] and was offline from then on.
fn offline_since_the_note_was_in_old() -> World {
    let mut world = World::new();
    world.sync_note();
    world.restart();
    world
}

fn goes(mut world: World, case: &str) -> World {
    let answer = world.ask_for_proof();
    assert!(
        answer.is_ok(),
        "{case}: {answer:?}, asked {:?}",
        world.asked
    );
    assert!(!world.has_note(), "{case}");
    world
}

#[test]
fn a_note_moved_to_the_trash_and_deleted_by_somebody_else_goes() {
    for (case, has_changed_before, has_changed_after, is_old_gone) in [
        ("nothing else has changed", false, false, false),
        (
            "the Trash got a new key before the note came",
            true,
            false,
            false,
        ),
        (
            "the Trash got a new key after the note had gone",
            false,
            true,
            false,
        ),
        ("the note's old folder is deleted too", false, false, true),
        ("all of that", true, true, true),
    ] {
        let mut world = offline_since_the_note_was_in_old();
        world.trust(&CAROL_);
        if has_changed_before {
            world.rekey(TRASH);
        }
        world.move_note(&CAROL_, TRASH);
        world.delete_note(&CAROL_);
        if has_changed_after {
            world.rekey(TRASH);
        }
        if is_old_gone {
            let _ = world.says.insert(OLD, None);
        }
        let mut world = goes(world, case);
        // The proof alone shows the folder, so nobody has to be able to read it.
        assert_eq!(world.reads_of(FOLDERS), 0, "{case}");
        let expected = if has_changed_before { 2 } else { 1 };
        assert_eq!(world.verified_epoch(TRASH), Some(expected), "{case}");
    }
}

/// Deletes the note as `person`, whose key this device has never read, after `mover`
/// has put it in the Trash.
fn deleted_by_a_new(person: &Person, mover: &Person, has_left: bool, case: &str) {
    for is_old_gone in [false, true] {
        let mut world = World::new();
        world.share_trash_with_dave();
        world.sync_note();
        world.read_folder(TRASH).unwrap();
        world.restart();
        world.move_note(mover, TRASH);
        world.delete_note(person);
        if has_left {
            remove_carol(&mut world.people);
        }
        if is_old_gone {
            let _ = world.says.insert(OLD, None);
        }
        assert!(!world.trusts(person));
        let mut world = goes(world, case);
        assert!(world.trusts(person), "{case}");
    }
}

#[test]
fn a_new_person_may_delete_if_the_verified_group_names_their_identity() {
    deleted_by_a_new(&CAROL_, &CAROL_, false, "a member of the team");
    deleted_by_a_new(&CAROL_, &CAROL_, true, "somebody who has left the team");
}

/// What this device had stored of the team is gone after a restore, and nothing else
/// says who Carol is.
#[test]
fn a_restored_device_reads_the_team_again_before_a_new_person_may_delete() {
    let mut world = World::new();
    world.sync_note();
    world.read_folder(TRASH).unwrap();
    let file = PreparedFile::of(&mut world.db);
    file.restore_onto(&mut world.db).unwrap();
    world.restart();
    world.move_note(&CAROL_, TRASH);
    world.delete_note(&CAROL_);

    let policies = std::mem::take(&mut world.people.policies);
    assert!(world.ask_for_proof().is_err(), "{:?}", world.asked);
    assert!(world.has_note() && !world.trusts(&CAROL_));

    world.people.policies = policies;
    world.asked.clear();
    let mut world = goes(world, "the server has the team again");
    assert!(world.trusts(&CAROL_));
    assert!(world.reads_of(POLICY) > 0, "{:?}", world.asked);
}

/// The row of the note comes with the file and names its last state. The new device has
/// verified nothing of it, so it needs the states before that one too, and the server
/// leaves those out if the device names the last one.
#[test]
fn a_note_out_of_a_backup_goes_from_a_new_device() {
    let mut world = World::new();
    world.trust(&CAROL_);
    world.move_note(&CAROL_, TRASH);
    world.sync_note();
    let head = world.head_of_note();
    let _ = world
        .db
        .exec(&SqlQuery {
            sql: "UPDATE \"documents\" SET access_state_hash = ?1".to_owned(),
            bindings: vec![SqlValue::Text(head)],
        })
        .unwrap();
    let file = PreparedFile::of(&mut world.db);
    forget(&mut world, "access_manifest_checkpoints", "true");
    file.restore_onto(&mut world.db).unwrap();
    world.restart();
    world.delete_note(&CAROL_);
    assert!(world.ask_for_proof().is_err(), "no folder is known yet");
    assert!(world.has_note());

    world.read_folder(TRASH).unwrap();
    let _ = goes(world, "the folder is known");
}

#[test]
fn a_new_person_may_delete_if_a_verified_folder_names_their_devices() {
    deleted_by_a_new(&DAVE_, &ALICE_, false, "shared with directly");
}

#[test]
fn a_deletion_counts_after_the_signer_has_lost_the_access() {
    let mut world = World::new();
    world.share_trash_with_dave();
    world.trust(&DAVE_);
    world.move_note(&ALICE_, TRASH);
    world.sync_note();
    world.restart();
    world.delete_note(&DAVE_);
    world.take_trash_from_dave();
    let mut world = goes(world, "removed after the deletion");
    assert_eq!(world.verified_epoch(TRASH), Some(2));
}

#[test]
fn a_note_goes_with_the_folders_that_it_was_in() {
    let mut world = World::new();
    world.trust(&CAROL_);
    world.move_note(&ALICE_, DEEP);
    world.sync_note();
    world.restart();
    world.delete_note(&CAROL_);
    for folder in [TRASH, SUB, DEEP] {
        let _ = world.says.insert(folder, None);
    }
    let _ = goes(world, "its folders are deleted too");
}

/// The purge names an older state of the folder than this device has verified. The
/// later one changed only the key, so the deletion counts, and one read of the
/// folder is enough for everything that this run asks about it.
#[test]
fn a_later_state_of_the_folder_that_leaves_it_in_place_does_not_keep_the_note() {
    for changed in [TRASH, SUB] {
        let mut world = World::new();
        world.trust(&CAROL_);
        world.move_note(&ALICE_, SUB);
        world.sync_note();
        world.delete_note(&CAROL_);
        world.rekey(changed);
        world.read_folder(changed).unwrap();
        world.restart();
        // The server's first proof does not hold, which is found out only after
        // the folder was read.
        let proof = world.proof.clone();
        forge_signature(&mut world.proof.as_mut().unwrap()["purgeEvent"]["event"]);
        assert!(world.ask_for_proof().is_err(), "{changed}");
        assert!(world.has_note(), "{changed}");
        world.proof = proof;
        let world = goes(world, changed);
        assert_eq!(world.reads_of(FOLDERS), 1, "{changed}: {:?}", world.asked);
    }
}

#[test]
fn a_note_without_a_verified_head_goes_if_the_proof_shows_all_of_its_changes() {
    let mut world = World::new();
    world.trust(&CAROL_);
    world.list_note();
    world.restart();
    world.move_note(&CAROL_, TRASH);
    world.delete_note(&CAROL_);
    let _ = goes(world, "known from a listing");
}

#[test]
fn a_deletion_asks_for_the_proof_alone_if_this_device_has_verified_all_of_it() {
    let mut world = World::new();
    world.move_note(&ALICE_, TRASH);
    world.sync_note();
    world.asked.clear();
    world.delete_note(&ALICE_);
    let world = goes(world, "everything is known");
    assert_eq!(
        (world.asked.len(), world.reads_of(POLICY)),
        (1, 0),
        "{:?}",
        world.asked
    );
}

fn commit_claim_with_leaf(world: &mut World, leaf: &serde_json::Value) {
    let proof = world.proof.clone().unwrap();
    let (_, team) = people_and_team();
    let groups = StringMap::from([(team.principal_id.clone(), team)]);
    let mut signers = WriterKeyMap::new();
    for person in [&*ALICE_, &*CAROL_] {
        let fp = hex_lower(&sha256_bytes(&person.actor.author.signer_public_key));
        let _ = signers.insert(
            WriterKeyIdentity::new(
                person.user.user_id,
                &person.actor.author.signer_device_id,
                &fp,
            ),
            person.actor.author.signer_public_key.clone(),
        );
    }
    let clock = FixedClock(1_775_200_000_000);
    let mut http = DynamicMockHttp::new(|_req: &HttpRequest| json_resp(200, &proof));
    let mut client = authed_mock_client(&mut http, &clock);
    let committed = fetch_and_commit_claim(
        &mut world.db,
        &mut client,
        &FetchPurgeClaimContext {
            signers: &signers,
            groups: &groups,
            document_id: DocumentId::new(DOC),
            organization_id: OrganizationId::new(ORG),
            folder: leaf,
            verified_head: None,
            app_kind: "notes",
            now_iso: "2026-04-03T00:00:00.000Z",
        },
    );
    assert!(committed.is_ok(), "{committed:?}");
    assert!(world.knows_deletion());
}

#[test]
fn fetch_and_commit_claim_accepts_an_ancestor_later_proof_over_a_leaf_folder() {
    let mut world = World::new();
    world.trust(&CAROL_);
    world.move_note(&ALICE_, SUB);
    world.sync_note();
    world.delete_note(&CAROL_);
    // Rekey the ancestor (TRASH), leaving leaf SUB at epoch 1.
    world.rekey(TRASH);
    world.read_folder(TRASH).unwrap();
    let leaf = world.folder(SUB);
    commit_claim_with_leaf(&mut world, &leaf);
}

#[test]
fn a_full_history_proof_against_a_mid_chain_pin_is_accepted() {
    let mut world = World::new();
    world.trust(&CAROL_);
    // Epoch 1 in OLD -> moved to SUB (synced and pinned mid-chain) -> moved to TRASH & purged.
    world.move_note(&CAROL_, SUB);
    world.sync_note();
    world.move_note(&CAROL_, TRASH);
    world.delete_note(&CAROL_);
    let leaf = world.folder(TRASH);
    commit_claim_with_leaf(&mut world, &leaf);
}

fn ask_for_proof_with_sessions(
    world: &mut World,
    app_kind: &str,
    sessions: &mut DocumentSessionManager,
) -> Result<(), SyncError> {
    let mut step =
        RecoverDocumentPurgeStep::new(app_kind.to_owned(), "loc-note".to_owned(), DOC.to_owned());
    let mut warmed = StringSet::new();
    world
        .run(|d, incoming| {
            let mut sd: StepRuntimeDeps<'_, WorldPorts> = StepRuntimeDeps {
                exec: d.exec,
                storage: d.storage,
                blob_store: None,
                crypto: d.crypto,
                rng: d.rng,
                held_citations: d.held_citations,
                editing_sessions: Some(sessions),
                env: d.env,
            };
            step.step(&mut sd, incoming, &mut warmed)
        })
        .map(drop)
}

#[test]
fn open_dirty_session_is_rescued_into_recovery_and_rolled_back_on_savepoint_error() {
    let mut world = World::new();
    world.move_note(&ALICE_, TRASH);
    world.sync_note();
    world.delete_note(&ALICE_);

    let mut mgr = DocumentSessionManager::new();
    let mut rng = TestRng(77);
    let mut opts = OpenDocumentSessionOptions::new("loc-note", 42, "2026-04-03T00:00:00.000Z");
    opts.app_kind = "notes".to_owned();
    opts.create_if_missing = false;
    let _ = mgr.open_session(&mut world.db, &mut rng, &opts).unwrap();
    let _ = mgr
        .apply_edit(
            &mut world.db,
            &mut rng,
            "loc-note",
            &DocumentSessionEdit::SetText {
                text: "Unsaved engine draft".to_owned(),
            },
            DocumentSessionCommitMode::StageOnly,
            "2026-04-03T00:01:00.000Z",
        )
        .unwrap();

    // Fail the commit_doc_purge savepoint AFTER staging the dirty delta: both
    // SQLite AND the in-memory session must roll back cleanly.
    let _ = world
        .db
        .exec(&SqlQuery {
            sql: r#"CREATE TEMP TRIGGER fail_purge_mark
                    BEFORE UPDATE ON "documents"
                    WHEN NEW.sync_failure_code = 'remotely_purged'
                    BEGIN SELECT RAISE(ABORT, 'simulated purge failure'); END"#
                .to_owned(),
            bindings: Vec::new(),
        })
        .unwrap();
    assert!(ask_for_proof_with_sessions(&mut world, "notes", &mut mgr).is_err());
    assert!(!world.knows_deletion());
    assert!(!has_queued_history_updates(&mut world.db, "notes", "loc-note").unwrap());
    assert!(mgr.get("loc-note").unwrap().unsaved_local_edits());

    // Clear the failure trigger and retry: unsaved draft is flushed into Recovery.
    let _ = world
        .db
        .exec(&SqlQuery {
            sql: "DROP TRIGGER temp.fail_purge_mark".to_owned(),
            bindings: Vec::new(),
        })
        .unwrap();
    ask_for_proof_with_sessions(&mut world, "notes", &mut mgr).unwrap();
    assert!(world.knows_deletion());
    let rec = get_document(&mut world.db, "notes", "loc-note")
        .unwrap()
        .expect("dirty open note must remain in Recovery");
    assert!(matches!(
        rec.sync_failure,
        DocumentSyncFailure::RemotelyPurged { .. }
    ));
    assert_eq!(
        get_document_projection(&mut world.db, "loc-note")
            .unwrap()
            .and_then(|p| p.container_id),
        None
    );
    assert!(mgr.sync_refresh_all(&mut world.db).is_empty());
    let session = mgr.get("loc-note").expect("session remains open read-only");
    assert!(!session.unsaved_local_edits());
    assert_eq!(
        session.write_access(),
        DocumentSessionWriteAccess::RemotelyPurged
    );
    assert_eq!(
        session
            .snapshot(None, ProjectionSliceChanges::default())
            .text,
        "Unsaved engine draft"
    );
}
