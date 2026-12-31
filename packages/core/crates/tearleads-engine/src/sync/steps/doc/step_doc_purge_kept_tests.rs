//! A proof that does not follow from what this device has verified deletes nothing
//! and leaves nothing behind.
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use serde_json::{Value, json};
use tearleads_client::ports::{SqlQuery, StoragePort as _};
use tearleads_client::repos::checkpoints::{
    advance_principal_policy_checkpoint, pin_principal_policy_owner,
};
use tearleads_client::sync::attention::SyncRefusalCode;
use tearleads_core::canonical::StringMap;
use tearleads_core::keying::{KeyingRefusalKind, KeyingVerificationCode};

use crate::admin::tests::admin_roster_vouching_fixtures::{MEMBER_GRP as TEAM, ORG_ID as ORG};
use crate::sync::tests::sync_container_stale_projection_helpers::folder_in;
use crate::sync::tests::sync_container_test_helpers::SplitMixRng;

use crate::sync::SyncError;
use crate::sync::WriterKeyMap;
use crate::sync::deletions::purge::{
    DocumentPurgeCommitContext, DocumentPurgeLocalMode, VerifiedContainerPath,
    verify_and_commit_document_purge_proof,
};
use crate::sync::deletions::purge_claim::PurgeClaim;
use crate::sync::deletions::purge_standing::is_refused_deletion;
use crate::sync::deletions::purge_types::PurgeClaimCommitContext;
use crate::sync::deletions::purge_world::{
    ALICE_, CAROL_, DAVE_, DEEP, EVE_, OLD, ROOT, SUB, TRASH, World, forge_signature,
};
use crate::sync::deletions::purge_world_people::people_and_team;
use crate::sync::ids::{DocumentId, OrganizationId};
use crate::sync::keys::content_key_signer_fixture::DOC;
use crate::sync::runner::executor_authz::build_optional_policies;
use crate::sync::transport::coordinator_types::classify_sync_error;

/// What becomes of the note.
pub(in crate::sync) enum Kept {
    /// As if the server had sent no proof: an honest person can be behind it.
    Unproven,
    /// The server contradicts what this device has verified.
    Refused(KeyingVerificationCode),
}

pub(in crate::sync) fn stays(world: &mut World, kept: &Kept, case: &str) {
    let folders = [ROOT, OLD, TRASH, SUB, DEEP];
    let before = folders.map(|id| world.verified_epoch(id));
    let answer = world.ask_for_proof();
    match (kept, &answer) {
        (Kept::Unproven, Err(SyncError::MissingPurgeProof)) => {}
        (Kept::Refused(expected), Err(SyncError::Keying(refusal))) => {
            let KeyingRefusalKind::Verification(code) = refusal.kind else {
                panic!("{case}: {refusal:?}");
            };
            assert_eq!(code, *expected, "{case}: {refusal:?}");
            assert!(is_refused_deletion(&refusal.message), "{case}: {refusal:?}");
        }
        _ => panic!("{case}: {answer:?}, asked {:?}", world.asked),
    }
    assert!(world.has_note(), "{case}");
    let after = folders.map(|id| world.verified_epoch(id));
    assert_eq!(after, before, "{case}");
}

/// The note is in a folder in the Trash, and Carol deletes it there. The server
/// holds the proof back.
pub(in crate::sync) fn deleted_in(folder: &'static str) -> World {
    let mut world = World::new();
    world.trust(&CAROL_);
    world.move_note(&ALICE_, folder);
    world.sync_note();
    world.delete_note(&CAROL_);
    world
}

/// The user has changed their mind since the deletion, so an old proof must not
/// delete what they have taken out of the Trash again. The note's own head does
/// not tell: only the folder has moved.
#[test]
fn an_old_proof_does_not_delete_what_was_restored_with_its_folder() {
    for (note_in, restored) in [(SUB, SUB), (DEEP, SUB)] {
        let mut world = deleted_in(note_in);
        world.move_folder(restored, ROOT);
        world.read_folder(restored).unwrap();
        world.restart();
        stays(&mut world, &Kept::Unproven, note_in);
    }
}

#[test]
fn an_old_proof_does_not_delete_a_note_that_was_restored_itself() {
    let mut world = deleted_in(TRASH);
    world.move_note(&ALICE_, OLD);
    world.sync_note_again();
    world.restart();
    let older = Kept::Refused(KeyingVerificationCode::Rollback);
    stays(&mut world, &older, "the note moved back");
}

#[test]
fn a_signer_who_has_lost_the_access_cannot_delete_with_an_old_date() {
    let mut world = World::new();
    world.share_trash_with_dave();
    world.trust(&DAVE_);
    world.move_note(&ALICE_, TRASH);
    world.sync_note();
    world.delete_note(&DAVE_);
    world.take_trash_from_dave();
    world.read_folder(TRASH).unwrap();
    world.restart();
    stays(&mut world, &Kept::Unproven, "removed");
}

/// This device has verified a later state of the folder, and asks what it is now.
#[test]
fn no_answer_about_the_folder_takes_this_device_back() {
    let older = World::new().folder(TRASH);
    for (case, answer) in [("an older state", Some(older)), ("no folder", None)] {
        let mut world = deleted_in(TRASH);
        world.rekey(TRASH);
        world.read_folder(TRASH).unwrap();
        world.restart();
        let _ = world.says.insert(TRASH, answer);
        stays(&mut world, &Kept::Unproven, case);
    }
}

#[test]
fn a_stranger_is_not_trusted_for_signing_a_deletion() {
    let mut world = World::new();
    world.sync_note();
    world.restart();
    world.delete_note(&EVE_);
    stays(&mut world, &Kept::Unproven, "nothing names the person");
    assert!(!world.trusts(&EVE_));
    assert_eq!(world.reads_of("/auth/"), 0, "{:?}", world.asked);
}

/// The team names Carol's identity, and the Trash Dave's devices. The server gives
/// each of them Eve's keys.
#[test]
fn a_person_with_other_keys_than_the_verified_states_name_is_made_up() {
    for person in [&CAROL_, &DAVE_] {
        let mut world = World::new();
        world.share_trash_with_dave();
        world.move_note(&ALICE_, TRASH);
        world.sync_note();
        world.restart();
        world.delete_note(person);
        world.replace_keys_with_those_of_eve(person);
        let made_up = Kept::Refused(KeyingVerificationCode::HashMismatch);
        stays(&mut world, &made_up, person.user.user_id);
        assert!(!world.trusts(person));
    }
}

#[test]
fn a_note_without_a_verified_head_stays_if_the_proof_hides_its_changes() {
    let mut world = World::new();
    world.trust(&CAROL_);
    world.list_note();
    world.restart();
    world.move_note(&CAROL_, TRASH);
    world.delete_note(&CAROL_);
    world.hides_history = true;
    stays(&mut world, &Kept::Unproven, "no history");
}

/// This device has lost what it had verified in `table`.
pub(in crate::sync) fn forget(world: &mut World, table: &str, condition: &str) {
    let query = SqlQuery {
        sql: format!("DELETE FROM \"{table}\" WHERE {condition}"),
        bindings: Vec::new(),
    };
    let _ = world.db.exec(&query).unwrap();
}

#[test]
fn a_path_of_unknown_folders_proves_nothing() {
    let mut world = World::new();
    world.trust(&CAROL_);
    world.sync_note();
    forget(
        &mut world,
        "access_manifest_checkpoints",
        "object_kind = 'container'",
    );
    world.restart();
    world.delete_note(&CAROL_);
    stays(&mut world, &Kept::Unproven, "no folder is known");
}

/// Taking over a group on a proof's word would take over its people as well.
#[test]
fn a_group_that_only_the_proof_names_proves_nothing() {
    let mut world = World::new();
    world.trust(&CAROL_);
    world.sync_note();
    forget(&mut world, "principal_policy_checkpoints", "TRUE");
    world.restart();
    world.rekey(ROOT);
    world.delete_note(&CAROL_);
    stays(&mut world, &Kept::Unproven, "the team is not known");
    assert_eq!(world.reads_of("/policy"), 0, "{:?}", world.asked);
}

#[test]
fn another_state_of_what_this_device_has_verified_is_refused() {
    let fork = || Kept::Refused(KeyingVerificationCode::Equivocation);
    let mut world = deleted_in(TRASH);
    world.restart();
    world.proof.as_mut().unwrap()["documentManifest"]["manifestHash"] = json!("f".repeat(64));
    stays(&mut world, &fork(), "of the note's head");

    let other = Kept::Refused(KeyingVerificationCode::ObjectMismatch);
    tampered("of another note", &other, |proof| {
        proof["documentManifest"]["state"]["documentId"] = json!("doc-other");
    });
    let changed = Kept::Refused(KeyingVerificationCode::HashMismatch);
    tampered("under the hash of the verified one", &changed, |proof| {
        let earlier = proof["documentManifestPredecessors"]
            .as_array_mut()
            .unwrap();
        earlier.last_mut().unwrap()["state"]["linkedContainerIds"] = json!([TRASH]);
    });
    tampered("of an earlier state of the note", &fork(), |proof| {
        let earlier = proof["documentManifestPredecessors"]
            .as_array_mut()
            .unwrap();
        let mut other = earlier.last().unwrap().clone();
        other["manifestHash"] = json!("f".repeat(64));
        earlier.insert(0, other);
    });

    let mut world = World::new();
    world.trust(&CAROL_);
    world.sync_note();
    let before = world.folder(TRASH);
    world.rekey(TRASH);
    world.read_folder(TRASH).unwrap();
    world.restart();
    world.change(TRASH, &before);
    world.share_trash_with_dave();
    world.move_note(&CAROL_, TRASH);
    world.delete_note(&CAROL_);
    stays(&mut world, &fork(), "of a folder");
}

/// Commits the proof as Carol's, without showing anything beyond it.
fn commit_alone(world: &mut World) -> Result<(), SyncError> {
    let (_, team) = people_and_team();
    let groups = [(team.principal_id.clone(), team)].into_iter().collect();
    let proof = world.proof.clone().unwrap();
    let path = json!({ "path": proof["authorizingContainerPath"] });
    let path = VerifiedContainerPath::from_verified_projection(&path).unwrap();
    let policies = build_optional_policies(&groups);
    verify_and_commit_document_purge_proof(
        &mut world.db,
        &proof,
        &DocumentPurgeCommitContext {
            document_id: DocumentId::new(DOC),
            organization_id: OrganizationId::new(ORG),
            signer_public_key: &CAROL_.actor.author.signer_public_key,
            authorizing_path: &path,
            principal_policies: policies.as_ref(),
            recreation_secret: None,
            app_kind: "notes",
            now_iso: "2026-04-03T00:00:00.000Z",
        },
    )
    .map(drop)
}

/// The sync can verify more between the answer and the commit, so the commit
/// compares everything again.
#[test]
fn the_commit_itself_takes_nothing_that_was_not_shown() {
    let mut moved = World::new();
    moved.sync_note();
    moved.read_folder(TRASH).unwrap();
    moved.move_note(&CAROL_, TRASH);
    moved.delete_note(&CAROL_);
    let mut new_folder_state = World::new();
    new_folder_state.move_note(&ALICE_, TRASH);
    new_folder_state.sync_note();
    new_folder_state.rekey(TRASH);
    new_folder_state.delete_note(&CAROL_);
    let mut later_folder_state = deleted_in(TRASH);
    later_folder_state.rekey(TRASH);
    later_folder_state.read_folder(TRASH).unwrap();
    for (case, mut world) in [
        ("a new head", moved),
        ("a new state of the folder", new_folder_state),
        ("a later state of the folder", later_folder_state),
    ] {
        let answer = commit_alone(&mut world);
        assert!(
            matches!(answer, Err(SyncError::MissingPurgeProof)),
            "{case}: {answer:?}"
        );
        assert!(world.has_note(), "{case}");
    }
    let mut known = deleted_in(TRASH);
    commit_alone(&mut known).unwrap();
    assert!(known.knows_deletion());
}

/// Changes one thing in a proof that this device would accept, with the note in
/// the Trash and its way there new.
fn tampered(case: &str, kept: &Kept, change: impl FnOnce(&mut Value)) {
    let mut world = World::new();
    world.trust(&CAROL_);
    world.sync_note();
    world.restart();
    world.rekey(TRASH);
    world.move_note(&CAROL_, TRASH);
    world.delete_note(&CAROL_);
    change(world.proof.as_mut().unwrap());
    stays(&mut world, kept, case);
}

#[test]
fn every_change_since_the_verified_states_has_to_be_shown_and_signed() {
    tampered("no earlier states of the Trash", &Kept::Unproven, |proof| {
        proof["documentContainerManifestHistory"] = json!([]);
    });
    tampered("no earlier states of the note", &Kept::Unproven, |proof| {
        proof["documentManifestPredecessors"] = json!([]);
    });
    let unsigned = || Kept::Refused(KeyingVerificationCode::SignatureMismatch);
    tampered(
        "a move of the note that nobody signed",
        &unsigned(),
        |proof| {
            forge_signature(&mut proof["documentManifest"]["event"]["event"]);
        },
    );
    tampered(
        "a state of the Trash that nobody signed",
        &unsigned(),
        |proof| {
            forge_signature(&mut proof["authorizingContainerPath"][1]["event"]["event"]);
        },
    );
    // Tampering inside history must surface as a security incident, not an unproven deferral.
    let tampered_bytes = Kept::Refused(KeyingVerificationCode::HashMismatch);
    tampered(
        "conflicting bytes for an earlier state of the Trash",
        &tampered_bytes,
        |proof| {
            let mut bogus = proof["authorizingContainerPath"][1].clone();
            bogus["state"]["epoch"] = json!(99);
            proof["documentContainerManifestHistory"]
                .as_array_mut()
                .unwrap()
                .push(bogus);
        },
    );
}

#[test]
fn an_older_folder_head_in_a_proof_must_be_signed_and_an_ancestor_of_the_pinned_head() {
    let mut forged = deleted_in(SUB);
    forged.rekey(SUB);
    forged.read_folder(SUB).unwrap();
    forged.restart();
    forge_signature(
        &mut forged.proof.as_mut().unwrap()["authorizingContainerPath"][2]["event"]["event"],
    );
    stays(
        &mut forged,
        &Kept::Refused(KeyingVerificationCode::SignatureMismatch),
        "forged older folder manifest",
    );

    let mut diverged = deleted_in(SUB);
    let trash = diverged.folder(TRASH);
    diverged.rekey(SUB);
    diverged.read_folder(SUB).unwrap();
    diverged.restart();
    // A validly signed epoch-1 fork of SUB that is not an ancestor of SUB@2.
    let fork_sub = folder_in(&mut SplitMixRng(0xF02C_50B1), &trash, SUB, &ALICE_.actor);
    let fork_bundle = fork_sub["path"].as_array().unwrap().last().unwrap().clone();
    diverged.proof.as_mut().unwrap()["authorizingContainerPath"][2] = fork_bundle;
    stays(
        &mut diverged,
        &Kept::Refused(KeyingVerificationCode::Equivocation),
        "forked older folder manifest",
    );
}

#[test]
fn a_missing_purge_signer_key_defers_as_remote_not_found_uncoded() {
    let mut world = deleted_in(TRASH);
    let proof = world.proof.clone().unwrap();
    let claim =
        PurgeClaim::read(&mut world.db, proof, crate::sync::ids::DocumentId::new(DOC)).unwrap();
    let signers = WriterKeyMap::new();
    let groups = StringMap::new();
    let err = claim
        .commit(
            &mut world.db,
            &PurgeClaimCommitContext {
                signers: &signers,
                groups: &groups,
                document_id: DocumentId::new(DOC),
                app_kind: "notes",
                now_iso: "2026-04-03T00:00:00.000Z",
                local_mode: DocumentPurgeLocalMode::AutoTeardownCleanOrDetachDirty,
            },
            None,
        )
        .unwrap_err();
    assert!(matches!(err, SyncError::MissingPurgeProof), "{err:?}");
    assert_eq!(
        classify_sync_error(&err),
        Some(SyncRefusalCode::RemoteNotFoundUncoded)
    );
}

#[test]
fn a_proof_citing_a_pinned_group_from_another_organization_is_refused() {
    let other_org = "99999999-2222-4333-8444-555555555555";
    let foreign_group = "88888888-2222-4333-8444-555555555555";
    let mut world = World::new();
    world.trust(&CAROL_);
    world.sync_note();
    let _ = pin_principal_policy_owner(&mut world.db, "group", foreign_group, other_org).unwrap();
    let _ = advance_principal_policy_checkpoint(
        &mut world.db,
        "group",
        foreign_group,
        other_org,
        1,
        &"11".repeat(32),
        "2026-04-03T00:00:00.000Z",
    )
    .unwrap();
    world.restart();
    world.move_note(&CAROL_, TRASH);
    world.delete_note(&CAROL_);
    // Inject an unverified container bundle in evidence citing the foreign org's pinned group.
    world.proof.as_mut().unwrap()["documentContainerManifestHistory"]
        .as_array_mut()
        .unwrap()
        .push(json!({
            "manifestHash": "22".repeat(32),
            "state": {
                "organizationId": other_org,
                "referencedPrincipalHeads": [{
                    "principalType": "group",
                    "principalId": foreign_group,
                    "version": 1,
                    "keyEpoch": 1,
                    "stateHash": "11".repeat(32),
                    "keyFingerprint": "33".repeat(32),
                }],
            },
        }));
    stays(
        &mut world,
        &Kept::Refused(KeyingVerificationCode::ObjectMismatch),
        "foreign org pinned group",
    );
    assert_eq!(world.reads_of("/policy"), 0, "{:?}", world.asked);
    assert_eq!(world.reads_of("/auth/"), 0, "{:?}", world.asked);
}

#[test]
fn a_tampered_group_policy_during_purge_recovery_is_marked_as_refused_deletion() {
    let mut world = World::new();
    world.sync_note();
    world.restart();
    world.move_note(&CAROL_, TRASH);
    world.delete_note(&CAROL_);
    // Tamper the team policy signature served during WarmPolicies.
    let key = format!("/principals/group/{TEAM}/policy");
    let policy = world.people.policies.get_mut(&key).unwrap();
    forge_signature(&mut policy["currentState"]);
    stays(
        &mut world,
        &Kept::Refused(KeyingVerificationCode::SignatureMismatch),
        "tampered group policy",
    );
}
