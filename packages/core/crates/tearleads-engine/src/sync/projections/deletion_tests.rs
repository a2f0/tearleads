//! Which proofs that a folder was deleted a device accepts, and what is left of them.
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use serde_json::{Value, json};
use tearleads_client::ports::{HttpPort, HttpRequest, HttpResponse};
use tearleads_client::repos::checkpoints::{PrincipalPolicyPin, get_principal_policy_checkpoint};
use tearleads_client::repos::incidents::{SecurityIncidentRecord, list_security_incidents};
use tearleads_client::repos::refused_roots::ROOT_REFUSED;
use tearleads_core::canonical::StringMap;
use tearleads_core::keying::{KeyingRefusalKind, KeyingVerificationCode as Code};

use super::{FolderDeletionProvePorts, FolderDeletions, ProvenDeletions};
use crate::admin::tests::admin_roster_vouching_fixtures::{
    ALICE, CAROL, EVE, MEMBER_GRP as TEAM, ORG_ID as ORG,
};
use crate::blobs::PureRustBulkCrypto;
use crate::sync::SyncError;
use crate::sync::deletions::purge_world::{
    ALICE_, CAROL_, DAVE_, EVE_, OLD, Person, ROOT, SUB, TRASH, World, forge_signature,
};
use crate::sync::deletions::purge_world_people::remove_carol;
use crate::sync::proj::projections_citations::UsedHeldCitations;
use crate::sync::projections_wire::HeldProjectionCitations;
use crate::sync::tests::sync_container_query_helpers::encode_container_query_response;
use crate::sync::tests::sync_container_stale_projection_helpers::folder_in;
use crate::sync::tests::sync_container_test_helpers::{
    DynamicMockHttp, SplitMixRng, UserActor, authed_mock_client, make_ctx, make_root_plan,
    signer_keys_for,
};
use crate::sync::tests::sync_folder_deletion_helpers::{encode_deletions, sign_deletion};
use crate::test_support::{FixedClock, TestRng, seed_founder};

const QUERY: &str = "/containers/writer-projections/query";

/// `person` deletes `folder`, which the server serves with all of its history.
fn deleted_by(world: &World, person: &Person, folder: &Value) -> Value {
    let mut proof = sign_deletion(&mut SplitMixRng(0xDE1), folder, &person.actor.author);
    let path = folder["path"].as_array().unwrap();
    proof["containerKeks"][0]["containerManifestHistory"] = json!(world.states_behind(path, &[]));
    proof
}

fn used(hash: &str) -> UsedHeldCitations {
    let mut used = UsedHeldCitations::default();
    let _ = used.bundle_hashes.insert(hash.to_owned());
    used
}

/// This device checks `proof` before it leaves the folder out of a change. The server
/// sends `again` if it is asked once more. Returns what this device asked for.
fn check(
    world: &mut World,
    proof: &Value,
    used: UsedHeldCitations,
    again: Option<&Value>,
) -> (Result<(), SyncError>, Vec<String>) {
    let mut proven = ProvenDeletions::default();
    let again = again.map(|proof| encode_deletions(&[proof]));
    let (checked, asked) = check_unless_proven(world, &[proof], used, again.as_ref(), &mut proven);
    let id = proof["containerId"].as_str().unwrap();
    assert_eq!(proven.has(id), checked.is_ok());
    (checked, asked)
}

/// The same for the `proofs` of one change, in turn. The server answers `again` if it is
/// asked for the last one once more.
fn check_unless_proven(
    world: &mut World,
    proofs: &[&Value],
    used: UsedHeldCitations,
    again: Option<&HttpResponse>,
    proven: &mut ProvenDeletions,
) -> (Result<(), SyncError>, Vec<String>) {
    let id_of = |proof: &Value| proof["containerId"].as_str().unwrap().to_owned();
    let last = id_of(proofs.last().unwrap());
    let proofs = proofs.iter().map(|&proof| (id_of(proof), proof.clone()));
    let (keys, targets) = (ALICE_.actor.caller_keys(), StringMap::new());
    let (groups, signers) = (StringMap::new(), signer_keys_for(&[&ALICE_.actor]));
    let ctx = make_ctx(&ALICE_.actor, &keys, &targets, &groups, &signers);
    let people = &mut world.people;
    let mut http = DynamicMockHttp::new(|request: &HttpRequest| {
        if !request.url.ends_with(QUERY) {
            return people.send(request).unwrap();
        }
        let body: Value = serde_json::from_slice(&request.body).unwrap();
        assert_eq!(body["includeDeletionProofs"], true, "{body}");
        assert_eq!(body["containerIds"], json!([last]), "{body}");
        again.expect("a proof that nobody asked for").clone()
    });
    let clock = FixedClock(1_775_200_000_000);
    let mut client = authed_mock_client(&mut http, &clock);
    let mut rng = SplitMixRng(0xDE2);
    let mut held = HeldProjectionCitations::default();
    let mut del_ports = FolderDeletionProvePorts {
        storage: &mut world.db,
        client: &mut client,
        crypto: &PureRustBulkCrypto,
        rng: &mut rng,
        held: &mut held,
    };
    let checked =
        FolderDeletions::new(proofs.collect(), used).prove(&mut del_ports, &ctx, None, proven);
    let asked = http.requests.into_iter().map(|request| request.url);
    (checked, asked.collect())
}

/// The epochs that this device has verified of the folders on the way to [`SUB`].
fn epochs(world: &mut World) -> [Option<i64>; 3] {
    [ROOT, TRASH, SUB].map(|id| world.verified_epoch(id))
}

/// The proof is accepted, and what this device knows of the folders stays as it is.
fn accepts(world: &mut World, proof: &Value) {
    let before = epochs(world);
    let (checked, asked) = check(world, proof, UsedHeldCitations::default(), None);
    checked.unwrap();
    assert!(!asked.iter().any(|url| url.ends_with(QUERY)), "{asked:?}");
    assert_eq!(epochs(world), before);
    assert_eq!(incidents(world), [""; 0]);
}

/// The proof is refused, the user is told why, and nothing of it stays.
fn refuses(world: &mut World, proof: &Value, code: Code) {
    refuses_as(world, proof, code, "container.deletion.verify");
}

/// The `operation` of the incident decides what the app says about it.
fn refuses_as(world: &mut World, proof: &Value, code: Code, operation: &str) {
    let before = epochs(world);
    let (checked, _) = check(world, proof, UsedHeldCitations::default(), None);
    let err = checked.unwrap_err();
    let SyncError::Keying(refusal) = &err else {
        panic!("not refused as {code:?}: {err:?}");
    };
    assert_eq!(refusal.kind, KeyingRefusalKind::Verification(code), "{err}");
    assert_eq!(epochs(world), before);
    assert_eq!(incidents(world), [format!("{} {operation}", code.as_str())]);
}

fn incidents(world: &mut World) -> Vec<String> {
    let incidents = list_security_incidents(&mut world.db, 10).unwrap();
    let named = |it: SecurityIncidentRecord| format!("{} {}", it.code, it.operation);
    incidents.into_iter().map(named).collect()
}

#[test]
fn an_admin_whom_this_device_has_not_met_may_have_deleted_the_folder() {
    let mut world = World::new();
    world.read_folder(SUB).unwrap();
    let proof = deleted_by(&world, &CAROL_, &world.folder(SUB));
    assert!(!world.trusts(&CAROL_));
    accepts(&mut world, &proof);
    assert!(world.trusts(&CAROL_));

    // A new device can check it as well, and knows none of the folders afterwards.
    let mut world = World::new();
    accepts(&mut world, &proof);
    assert_eq!(epochs(&mut world), [None; 3]);
}

#[test]
fn only_an_admin_of_the_folder_can_have_deleted_it() {
    let mut world = World::new();
    world.trust(&EVE_);
    let proof = deleted_by(&world, &EVE_, &world.folder(SUB));
    refuses(&mut world, &proof, Code::Unauthorized);
}

#[test]
fn a_proof_that_was_changed_is_refused() {
    let mut world = World::new();
    let genuine = deleted_by(&world, &ALICE_, &world.folder(SUB));
    accepts(&mut world, &genuine);

    let mut forged = genuine.clone();
    forge_signature(&mut forged["deletion"]["event"]["event"]);
    refuses(&mut world, &forged, Code::SignatureMismatch);
}

/// The server takes the proof of one folder for another.
#[test]
fn the_proof_of_another_folder_shows_nothing() {
    let mut world = World::new();
    let mut proof = deleted_by(&world, &ALICE_, &world.folder(SUB));
    let trash = deleted_by(&world, &ALICE_, &world.folder(TRASH));
    proof["deletion"] = trash["deletion"].clone();
    refuses(&mut world, &proof, Code::ObjectMismatch);

    let mut world = World::new();
    let mut proof = trash;
    proof["containerId"] = json!(SUB);
    let (checked, _) = check(&mut world, &proof, UsedHeldCitations::default(), None);
    let err = checked.unwrap_err();
    assert!(err.to_string().contains("disagrees"), "{err}");
    // Nobody signed anything false here. The server sent the wrong thing.
    assert_eq!(incidents(&mut world), [""; 0]);
}

/// Somebody restored the folder, or gave it to others, after the state in the proof.
#[test]
fn a_proof_for_an_older_state_of_the_folder_is_refused() {
    let mut world = World::new();
    let proof = deleted_by(&world, &ALICE_, &world.folder(SUB));
    world.rekey(SUB);
    world.read_folder(SUB).unwrap();
    refuses(&mut world, &proof, Code::Rollback);
}

/// Two states of one folder at the same time cannot both be true.
#[test]
fn a_proof_with_another_history_is_refused() {
    for id in [SUB, TRASH, ROOT] {
        let mut world = World::new();
        let before = world.folder(id);
        world.rekey(id);
        world.read_folder(SUB).unwrap();
        world.change(id, &before);
        world.rekey(id);
        let proof = deleted_by(&world, &ALICE_, &world.folder(SUB));
        refuses(&mut world, &proof, Code::Equivocation);
    }
}

/// Nothing shows whether the signer still had access, but no other proof will ever
/// exist. If the change stopped, nobody could be removed from the group any more.
#[test]
fn a_folder_above_may_have_changed_since() {
    let mut world = World::new();
    world.share_trash_with_dave();
    world.trust(&DAVE_);
    let proof = deleted_by(&world, &DAVE_, &world.folder(SUB));
    world.take_trash_from_dave();
    world.read_folder(TRASH).unwrap();
    let known = world.verified_epoch(TRASH);
    assert!(known > proof["path"][1]["state"]["epoch"].as_i64());
    accepts(&mut world, &proof);
    assert_eq!(world.verified_epoch(TRASH), known);
}

/// It has to lead from what this device has verified to the states in the proof.
#[test]
fn a_proof_without_its_history_is_not_accepted() {
    let mut world = World::new();
    world.read_folder(SUB).unwrap();
    world.rekey(TRASH);
    let mut proof = deleted_by(&world, &ALICE_, &world.folder(SUB));
    accepts(&mut world, &proof);
    proof["containerKeks"][0]["containerManifestHistory"] = json!([]);
    let (checked, _) = check(&mut world, &proof, UsedHeldCitations::default(), None);
    let _ = checked.unwrap_err();
}

/// A stranger could sign a root folder with the ID of the organization.
#[test]
fn a_new_root_has_to_be_from_the_founder_of_the_organization() {
    let mut world = World::new();
    world.trust(&EVE_);
    seed_founder(&mut world.db, ORG, ALICE);
    let (eve, mut rng) = (&EVE_.actor, SplitMixRng(0xDE3));
    let root = make_root_plan(&mut TestRng(77), ORG, "ctr-made-up", eve).writer_projection;
    let folder = folder_in(&mut rng, &root, SUB, eve);
    let proof = sign_deletion(&mut rng, &folder, &eve.author);
    refuses_as(&mut world, &proof, Code::SignerMismatch, ROOT_REFUSED);
}

/// Whoever runs the server can found an organization of their own, and give a folder in
/// it the ID of a live one. A device that has not read the live one cannot tell by that.
#[test]
fn a_proof_from_another_organization_shows_nothing() {
    let mut world = World::new();
    world.trust(&EVE_);
    seed_founder(&mut world.db, "org-made-up", EVE);
    let mut author = EVE_.actor.author.clone();
    "org-made-up".clone_into(&mut author.organization_id);
    let eve = &UserActor {
        author,
        target: EVE_.actor.target.clone(),
        kem_sk: EVE_.actor.kem_sk.clone(),
    };
    let mut rng = SplitMixRng(0xDE4);
    let root = make_root_plan(&mut TestRng(78), "org-made-up", "ctr-made-up", eve);
    let folder = folder_in(&mut rng, &root.writer_projection, SUB, eve);
    let proof = sign_deletion(&mut rng, &folder, &eve.author);
    refuses(&mut world, &proof, Code::ObjectMismatch);
}

/// An admin of any folder of the organization can make one with the ID of the live one, and
/// a dishonest server takes it. Only a device that has read the live one can tell: a grant
/// names no more than the ID, also for a folder that is still there.
#[test]
fn a_device_that_knows_the_folder_refuses_the_proof_of_a_namesake() {
    let mut world = World::new();
    let mut rng = SplitMixRng(0xDE5);
    let namesake = folder_in(&mut rng, &world.folder(OLD), SUB, &ALICE_.actor);
    let proof = sign_deletion(&mut rng, &namesake, &ALICE_.actor.author);
    accepts(&mut world, &proof);
    world.read_folder(SUB).unwrap();
    refuses(&mut world, &proof, Code::Equivocation);
}

/// The server shows other keys for Carol, and has signed with them itself.
#[test]
fn a_new_signer_has_to_be_the_one_that_the_folders_name() {
    let mut world = World::new();
    let impostor = Person::new(99, CAROL);
    world.replace_keys_with_those_of_eve(&CAROL_);
    let proof = deleted_by(&world, &impostor, &world.folder(SUB));
    let (checked, _) = check(&mut world, &proof, UsedHeldCitations::default(), None);
    let _ = checked.unwrap_err();
    assert!(!world.trusts(&CAROL_));
}

/// What this device had of the states may be damaged, so it asks for them again.
#[test]
fn a_proof_that_rests_on_what_this_device_had_is_asked_for_again() {
    let mut world = World::new();
    let genuine = deleted_by(&world, &ALICE_, &world.folder(SUB));
    let mut damaged = genuine.clone();
    forge_signature(&mut damaged["path"][0]["event"]["event"]);
    let held = used(genuine["path"][0]["manifestHash"].as_str().unwrap());
    let (checked, asked) = check(&mut world, &damaged, held, Some(&genuine));
    checked.unwrap();
    assert_eq!(asked.iter().filter(|url| url.ends_with(QUERY)).count(), 1);
    assert_eq!(incidents(&mut world), [""; 0]);
}

/// A change reads its folders more than once if it has to give one a new key first.
#[test]
fn a_folder_is_proven_gone_once_in_a_change() {
    let mut world = World::new();
    let mut proof = deleted_by(&world, &ALICE_, &world.folder(SUB));
    let (mut proven, unused) = (ProvenDeletions::default(), UsedHeldCitations::default);
    let (checked, _) = check_unless_proven(&mut world, &[&proof], unused(), None, &mut proven);
    checked.unwrap();
    forge_signature(&mut proof["deletion"]["event"]["event"]);
    let (checked, asked) = check_unless_proven(&mut world, &[&proof], unused(), None, &mut proven);
    checked.unwrap();
    assert_eq!(asked, [""; 0]);
}

/// This device asks for the proof of [`SUB`] once more, and the server sends what `answer`
/// makes of a genuine one. That does not prove the folder gone.
fn refuses_again(answer: impl FnOnce(&World, &Value) -> HttpResponse) -> SyncError {
    let mut world = World::new();
    let genuine = deleted_by(&world, &ALICE_, &world.folder(SUB));
    let mut damaged = genuine.clone();
    forge_signature(&mut damaged["path"][0]["event"]["event"]);
    let held = used(genuine["path"][0]["manifestHash"].as_str().unwrap());
    let again = answer(&world, &genuine);
    let mut proven = ProvenDeletions::default();
    let (checked, _) =
        check_unless_proven(&mut world, &[&damaged], held, Some(&again), &mut proven);
    assert!(!proven.has(SUB));
    checked.unwrap_err()
}

#[test]
fn a_folder_that_is_served_when_its_proof_is_asked_for_again_was_not_deleted() {
    let err = refuses_again(|world, _| encode_container_query_response(&[&world.folder(SUB)]));
    let SyncError::Protocol(message) = &err else {
        panic!("{err:?}");
    };
    assert!(message.contains("now serves it"), "{message}");
}

/// Nor was one that is refused for another reason. The server may not prove the opposite in
/// the same answer.
#[test]
fn a_proof_that_is_asked_for_again_comes_only_with_the_answer_that_the_folder_is_gone() {
    for (status, code) in [(403, "forbidden"), (404, "not_found"), (409, "conflict")] {
        let err = refuses_again(|_, genuine| {
            let mut again = encode_deletions(&[genuine]);
            let mut body: Value = serde_json::from_slice(&again.body).unwrap();
            body["results"][0]["failure"]["status"] = json!(status);
            body["results"][0]["failure"]["code"] = json!(code);
            again.body = serde_json::to_vec(&body).unwrap();
            again
        });
        let SyncError::HttpStatus(http) = err else {
            panic!("{code}: {err:?}");
        };
        assert_eq!(http.status, status);
    }
}

#[test]
fn two_folders_of_one_change_may_have_been_deleted_by_different_people() {
    let mut world = World::new();
    let by_carol = deleted_by(&world, &CAROL_, &world.folder(SUB));
    let by_alice = deleted_by(&world, &ALICE_, &world.folder(OLD));
    let (mut proven, unused) = (ProvenDeletions::default(), UsedHeldCitations::default());
    let proofs = [&by_carol, &by_alice];
    let (checked, _) = check_unless_proven(&mut world, &proofs, unused, None, &mut proven);
    checked.unwrap();
    assert!(proven.has(SUB) && proven.has(OLD));
    assert_eq!(incidents(&mut world), [""; 0]);
}

/// What this device has just stored for the first folder says nothing about the second. A
/// server that is asked again could answer better, and nobody would hear of the first answer.
#[test]
fn a_proof_for_an_older_state_is_reported_also_after_a_valid_one() {
    let mut world = World::new();
    let older = deleted_by(&world, &ALICE_, &world.folder(SUB));
    world.rekey(SUB);
    world.read_folder(SUB).unwrap();
    let newer = encode_deletions(&[&deleted_by(&world, &ALICE_, &world.folder(SUB))]);
    let valid = deleted_by(&world, &CAROL_, &world.folder(OLD));
    let (mut proven, unused) = (ProvenDeletions::default(), UsedHeldCitations::default());
    let proofs = [&valid, &older];
    let (checked, asked) =
        check_unless_proven(&mut world, &proofs, unused, Some(&newer), &mut proven);
    let _ = checked.unwrap_err();
    assert!(!asked.iter().any(|url| url.ends_with(QUERY)), "{asked:?}");
    assert!(proven.has(OLD) && !proven.has(SUB));
    assert_eq!(
        incidents(&mut world),
        ["rollback container.deletion.verify"]
    );
}

/// Carol could delete the folder only as an admin of the team, which she has left since. As
/// with a folder above, no other proof will ever exist.
#[test]
fn the_signer_may_have_left_the_group_that_made_them_an_admin() {
    let mut world = World::new();
    let proof = deleted_by(&world, &CAROL_, &world.folder(SUB));
    remove_carol(&mut world.people);
    accepts(&mut world, &proof);

    // The same once this device knows that she has left.
    let known = get_principal_policy_checkpoint(&mut world.db, "group", TEAM).unwrap();
    let known = known.unwrap().pin;
    assert!(matches!(
        known,
        PrincipalPolicyPin::Pinned { version: 3, .. }
    ));
    accepts(&mut world, &proof);
}

#[path = "deletion_transparency_tests.rs"]
mod transparency_tests;
