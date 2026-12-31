//! Additional security regression tests for document purge proof verification:
//! lineage floor enforcement, cross-org event/path rejection, tampered purge
//! event incident preservation, root-pin enforcement, and the devices of whoever signed.
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use serde_json::json;
use tearleads_client::repos::identity_pins::{
    IdentityPinProvenance, advance_user_device_chain_checkpoint, get_user_device_chain_checkpoint,
};
use tearleads_client::repos::incidents::list_security_incidents;
use tearleads_client::sync::attention::SyncRefusalCode;
use tearleads_core::keying::KeyingVerificationCode;

use crate::admin::tests::admin_roster_vouching_fixtures::{NOW_ISO, ORIGIN, RosterUser};
use crate::sync::tests::sync_container_query_helpers::share_container_to;
use crate::sync::tests::sync_container_test_helpers::SplitMixRng;
use crate::test_support::TestRng;

use crate::sync::deletions::purge_world::{
    ALICE_, CAROL_, DAVE_, EVE_, Person, ROOT, TRASH, World,
};
use crate::sync::deletions::purge_world_people::carol_adds_dave;
use crate::sync::keys::content_key_signer_fixture::DOC;
use crate::sync::mutations::ContainerShareRecipient;
use crate::sync::steps::doc::step_doc_purge_kept_tests::{Kept, deleted_in, forget, stays};
use crate::sync::steps::policy::step_projection_checkpoints::record_keying_security_incident;
use crate::sync::transport::coordinator_types::classify_sync_error;

/// A revoked admin cannot delete a note by citing a stale folder state older
/// than the container head cited by the document's own verified history.
#[test]
fn a_revoked_admin_cannot_delete_with_a_folder_state_older_than_the_documents_history() {
    let mut world = World::new();
    world.share_trash_with_dave();
    world.trust(&DAVE_);
    // Offline device has pinned ROOT, OLD, and TRASH@2 (where Dave is still admin).
    world.sync_note();
    world.read_folder(TRASH).unwrap();
    let stale_trash_path = world.folder(TRASH)["path"].as_array().unwrap().clone();
    world.restart();

    // While offline, Alice revokes Dave from TRASH (TRASH@3) and moves the note into TRASH@3.
    world.take_trash_from_dave();
    world.move_note(&ALICE_, TRASH);

    // Revoked Dave signs a purge citing the new document head (which cites TRASH@3)
    // alongside the stale authorizing path [ROOT@1, TRASH@2].
    world.delete_note_with_path(&DAVE_, &stale_trash_path);
    stays(
        &mut world,
        &Kept::Refused(KeyingVerificationCode::Rollback),
        "revoked admin citing stale folder behind document history",
    );
}

#[test]
fn a_purge_event_or_path_from_another_organization_is_refused_as_object_mismatch() {
    let other_org = "99999999-2222-4333-8444-555555555555";
    let mut mismatched_event = deleted_in(TRASH);
    mismatched_event.restart();
    mismatched_event.proof.as_mut().unwrap()["purgeEvent"]["event"]["organizationId"] =
        json!(other_org);
    stays(
        &mut mismatched_event,
        &Kept::Refused(KeyingVerificationCode::ObjectMismatch),
        "purge event organization mismatch",
    );

    let mut mismatched_path = deleted_in(TRASH);
    mismatched_path.restart();
    mismatched_path.proof.as_mut().unwrap()["authorizingContainerPath"][1]["state"]["organizationId"] =
        json!(other_org);
    stays(
        &mut mismatched_path,
        &Kept::Refused(KeyingVerificationCode::ObjectMismatch),
        "authorizing path folder organization mismatch",
    );
    assert_eq!(
        mismatched_path.reads_of("/containers/writer-projections/query"),
        0,
        "{:?}",
        mismatched_path.asked
    );
}

#[test]
fn a_tampered_purge_event_with_missing_dependency_is_recorded_not_deferred() {
    let mut world = World::new();
    world.trust(&CAROL_);
    // Link the note into TRASH without unlinking OLD, so the document has 2 linked folders.
    world.link_note_into(&ALICE_, TRASH);
    world.sync_note();
    world.restart();
    // A purge event for a multi-linked document fails verify_document_purge_event
    // with MissingDependency and must record a security incident, not defer.
    world.delete_note(&CAROL_);
    stays(
        &mut world,
        &Kept::Refused(KeyingVerificationCode::MissingDependency),
        "multi-linked purge event",
    );
}

#[test]
fn an_unpinned_root_on_the_path_is_never_pinned_even_if_a_descendant_is_pinned() {
    let mut world = World::new();
    world.trust(&CAROL_);
    world.move_note(&ALICE_, TRASH);
    world.sync_note();
    // Drop only the root checkpoint while leaving TRASH pinned.
    forget(
        &mut world,
        "access_manifest_checkpoints",
        &format!("object_kind = 'container' AND object_id = '{ROOT}'"),
    );
    assert_eq!(world.verified_epoch(ROOT), None);
    assert_eq!(world.verified_epoch(TRASH), Some(1));
    world.restart();
    world.delete_note(&CAROL_);
    stays(
        &mut world,
        &Kept::Unproven,
        "unpinned root with pinned descendant",
    );
    assert_eq!(world.verified_epoch(ROOT), None);
}

#[test]
fn a_tampered_path_manifest_hash_is_refused_even_when_all_states_are_pinned() {
    let mut world = deleted_in(TRASH);
    world.restart();
    world.proof.as_mut().unwrap()["authorizingContainerPath"][1]["manifestHash"] =
        json!("f".repeat(64));
    stays(
        &mut world,
        &Kept::Refused(KeyingVerificationCode::HashMismatch),
        "tampered authorizingContainerPath manifestHash",
    );
}

#[test]
fn a_history_event_missing_an_ancestor_citation_is_refused_not_deferred() {
    let mut world = World::new();
    world.trust(&CAROL_);
    world.sync_note();
    world.restart();
    world.move_note(&CAROL_, TRASH);
    world.delete_note(&CAROL_);
    // Drop ROOT from the document head event's signed dependencyManifestHashes
    // (reconstruct_cited_container_paths returns MissingDependency: "event does not cite ancestor").
    let root_hash = world.folder(ROOT)["path"][0]["manifestHash"]
        .as_str()
        .unwrap()
        .to_owned();
    let head = &mut world.proof.as_mut().unwrap()["documentManifest"];
    let dep_hashes: Vec<String> = {
        let deps = head["event"]["event"]["dependencyManifestHashes"]
            .as_array_mut()
            .unwrap();
        deps.retain(|v| v.as_str() != Some(root_hash.as_str()));
        deps.iter()
            .filter_map(|v| v.as_str().map(str::to_owned))
            .collect()
    };
    // Re-sign the tampered event so signature verification passes and we reach citation checks.
    let body = head["event"]["body"].clone();
    let prev = head["event"]["event"]["previousManifestHash"]
        .as_str()
        .map(str::to_owned);
    let resigned = crate::sync::mutations::sign_access_event(
        &mut crate::sync::tests::sync_container_test_helpers::SplitMixRng(0x51A1),
        &crate::sync::mutations::AccessEventSignInput {
            object_kind: "document",
            object_id: crate::sync::keys::content_key_signer_fixture::DOC,
            organization_id: crate::admin::tests::admin_roster_vouching_fixtures::ORG_ID,
            event_type: head["event"]["event"]["eventType"].as_str().unwrap(),
            previous_manifest_hash: prev.as_deref(),
            dependency_manifest_hashes: &dep_hashes,
            body: &body,
            event_id: head["event"]["event"]["eventId"].as_str().unwrap(),
            signed_at: head["event"]["event"]["signedAt"].as_str().unwrap(),
        },
        &CAROL_.actor.author,
    )
    .unwrap();
    head["event"]["event"] = resigned.event;
    head["event"]["eventHash"] = json!(resigned.event_hash);
    stays(
        &mut world,
        &Kept::Refused(KeyingVerificationCode::MissingDependency),
        "signed event omitting ancestor from dependencyManifestHashes",
    );
}

/// Dave deletes the note in the Trash and shares the Trash with Carol, and this device reads
/// the Trash after both. So it knows his devices, and has asked for no proof yet.
fn deleted_by_dave(is_shared_after: bool) -> World {
    let mut world = World::new();
    world.trust(&DAVE_);
    world.share_trash_with_dave();
    world.move_note(&ALICE_, TRASH);
    if is_shared_after {
        world.delete_note(&DAVE_);
    }
    let recipient = ContainerShareRecipient::User {
        target: &CAROL_.actor.target,
        access_level: "read",
    };
    let trash = world.folder(TRASH);
    let mut rng = SplitMixRng(0xDA7E);
    let (shared, _) = share_container_to(&mut rng, &trash, &DAVE_.actor, &recipient, NOW_ISO);
    world.change(TRASH, &shared);
    if !is_shared_after {
        world.delete_note(&DAVE_);
    }
    world.sync_note();
    world.restart();
    world
}

/// The server shows another list of Dave's devices than before. One of the two is false, so
/// nothing that he signed deletes anything. There is one incident for it, wherever this device
/// comes across the list, and the user reads that the server does not have the note.
#[test]
fn a_second_history_of_a_signers_devices_deletes_nothing_and_is_recorded_once() {
    for (is_shared_after, operation, subject) in [
        // Nothing but the deletion has to be verified.
        (false, "document.deletion", ("document", DOC)),
        // The proof names an older state of the Trash, so this device asks what it is now.
        (
            true,
            "container.recipient.verify",
            ("user", DAVE_.user.user_id),
        ),
    ] {
        let mut same_list = deleted_by_dave(is_shared_after);
        same_list.ask_for_proof().unwrap();
        assert!(!same_list.has_note(), "{operation}");

        let mut world = deleted_by_dave(is_shared_after);
        world.people.register_user(&other_list_of(&DAVE_));
        keeps_the_note(&mut world, ("equivocation", operation), subject);
    }
}

/// The same if the list is only older than the one that this device has verified. Nobody can
/// have read further meanwhile, as nothing else runs.
#[test]
fn an_older_history_of_a_signers_devices_deletes_nothing_and_is_recorded() {
    let him = ("user", DAVE_.user.user_id);
    for (is_shared_after, operation, subject) in [
        (false, "document.deletion", ("document", DOC)),
        (true, "container.recipient.verify", him),
    ] {
        let mut world = deleted_by_dave(is_shared_after);
        verify_longer_list_of(&mut world, &DAVE_);
        keeps_the_note(&mut world, ("rollback", operation), subject);
    }
}

/// This device has verified one more change of the person's devices than the server shows.
fn verify_longer_list_of(world: &mut World, person: &Person) {
    let pin = person.user.pin(IdentityPinProvenance::Observed);
    let known = get_user_device_chain_checkpoint(
        &mut world.db,
        ORIGIN,
        &pin.user_id,
        &pin.signing_key_fingerprint,
        &pin.encapsulation_key_fingerprint,
    );
    let mut longer = known.unwrap().unwrap();
    longer.version += 1;
    longer.state_hash = "e".repeat(64);
    let _ = advance_user_device_chain_checkpoint(&mut world.db, &longer).unwrap();
}

fn other_list_of(person: &Person) -> RosterUser {
    person.user.with_another_list(&mut TestRng(98))
}

/// The server shows false devices. The note stays, and there is one incident for it.
fn keeps_the_note(world: &mut World, expected: (&str, &str), subject: (&str, &str)) {
    let (_, operation) = expected;
    let refusal = world.ask_for_proof().unwrap_err();
    assert!(world.has_note(), "{operation}");
    assert_eq!(
        classify_sync_error(&refusal),
        Some(SyncRefusalCode::RemoteNotFoundUncoded),
        "{operation}: {refusal:?}"
    );
    // The sync of the document records how it ended, unless a read has done that.
    let incident_subject = crate::sync::step_projection_checkpoints::KeyingIncidentSubject {
        trust_domain: Some(ORIGIN),
        operation: "document.sync",
        object_kind: "document",
        object_id: Some(DOC),
        organization_id: None,
    };
    record_keying_security_incident(&mut world.db, &incident_subject, &refusal, NOW_ISO);
    let incidents = list_security_incidents(&mut world.db, 10).unwrap();
    let [incident] = incidents.as_slice() else {
        panic!("{operation}: {incidents:?}");
    };
    let recorded = (incident.code.as_str(), incident.operation.as_str());
    assert_eq!(recorded, expected);
    let about = (incident.object_kind.as_str(), incident.object_id.as_deref());
    assert_eq!(about, (subject.0, Some(subject.1)));
    assert_eq!(incident.occurrence_count, 1, "{operation}");
}

/// The folder is shared with a group, and Carol signed the group's policy. This device meets
/// the other list of her devices while it reads the folder, before it can check the deletion.
#[test]
fn a_second_history_of_who_signed_a_groups_policy_is_recorded() {
    let id = CAROL_.user.user_id;
    let theirs = EVE_.user.user_id;
    for (is_known, code) in [(true, "equivocation"), (false, "object_mismatch")] {
        let mut same_list = changed_by_carol(is_known);
        same_list.ask_for_proof().unwrap();
        assert!(!same_list.has_note(), "{code}");

        let mut world = changed_by_carol(is_known);
        if is_known {
            world.people.register_user(&other_list_of(&CAROL_));
        } else {
            // Nothing to compare them with, but they are not even hers.
            let false_list = world.people.device_states[theirs].clone();
            let _ = world.people.device_states.insert(id.to_owned(), false_list);
        }
        let expected = (code, "container.recipient.verify");
        keeps_the_note(&mut world, expected, ("user", id));
    }
}

/// The same if her list is only older.
#[test]
fn an_older_history_of_who_signed_a_groups_policy_is_recorded() {
    let mut world = changed_by_carol(true);
    verify_longer_list_of(&mut world, &CAROL_);
    let expected = ("rollback", "container.recipient.verify");
    keeps_the_note(&mut world, expected, ("user", CAROL_.user.user_id));
}

/// Alice deleted the note, and Carol changed the group afterwards.
fn changed_by_carol(is_known: bool) -> World {
    let mut world = World::new();
    world.move_note(&ALICE_, TRASH);
    world.delete_note(&ALICE_);
    world.rekey(TRASH);
    if is_known {
        world.trust(&CAROL_);
        carol_adds_dave(&mut world.people);
        world.sync_note();
    } else {
        world.sync_note();
        carol_adds_dave(&mut world.people);
    }
    world.restart();
    assert_eq!(world.trusts(&CAROL_), is_known);
    world
}
