//! When a group gives up the grant of a folder whose deletion is proven. The folder is left
//! out of the change in each of these cases, except where the server shows two histories.
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use std::collections::BTreeMap;

use serde_json::{Value, json};
use tearleads_client::ports::{HttpPort, HttpRequest};
use tearleads_client::repos::checkpoints::{
    AccessManifestCheckpoint, advance_access_manifest_checkpoint,
};
use tearleads_client::repos::incidents::list_security_incidents;
use tearleads_core::canonical::StringMap;

use crate::admin::tests::admin_roster_vouching_fixtures::{ALICE, MEMBER_GRP as TEAM};
use crate::blobs::PureRustBulkCrypto;
use crate::sync::SyncError;
use crate::sync::deletions::purge_world::{
    ALICE_, CAROL_, DAVE_, OLD, Person, ROOT, SUB, TRASH, World,
};
use crate::sync::deletions::purge_world_people::people_and_team;
use crate::sync::mutations::GroupPrincipalPolicyRef;
use crate::sync::proj::projections_citations::UsedHeldCitations;
use crate::sync::projections::deletion::{FolderDeletions, GroupsNow, ProvenDeletions};
use crate::sync::projections_wire::HeldProjectionCitations;
use crate::sync::tests::fixtures::served_folder::leaf_bundle;
use crate::sync::tests::sync_container_query_helpers::encode_container_query_response;
use crate::sync::tests::sync_container_test_helpers::{
    DynamicMockHttp, SplitMixRng, authed_mock_client, make_ctx, signer_keys_for,
};
use crate::sync::tests::sync_folder_deletion_helpers::sign_deletion;
use crate::sync::tests::sync_transport_tests::json_resp;
use crate::sync::transport::lane_ports::SyncLanePorts;
use crate::test_support::FixedClock;

const MEMBERS: &str = "members";
const QUERY: &str = "/containers/writer-projections/query";

fn deleted_by(world: &World, person: &Person) -> Value {
    let folder = world.folder(SUB);
    let mut proof = sign_deletion(&mut SplitMixRng(0xDE1), &folder, &person.actor.author);
    let path = folder["path"].as_array().unwrap();
    proof["containerKeks"][0]["containerManifestHistory"] = json!(world.states_behind(path, &[]));
    proof
}

/// The organization's directory names the team as it is, with these members. Everybody is
/// still in the organization.
fn team_of(members: &[&str]) -> StringMap<GroupPrincipalPolicyRef> {
    let (_, mut team) = people_and_team();
    team.version += 1;
    team.state_hash = "7".repeat(64);
    team.member_user_ids = members.iter().map(|&id| id.to_owned()).collect();
    let everybody = [&ALICE_, &CAROL_, &DAVE_].map(|it| it.user.user_id.to_owned());
    let all = GroupPrincipalPolicyRef {
        principal_id: MEMBERS.to_owned(),
        member_user_ids: everybody.to_vec(),
        ..team.clone()
    };
    StringMap::from([(TEAM.to_owned(), team), (MEMBERS.to_owned(), all)])
}

/// A change that gives the group a new key checks `proof`, with `groups` as they are now.
/// Returns whether the group gives up the grant, and which folders this device asked for.
fn check(
    world: &mut World,
    proof: &Value,
    groups: Option<&StringMap<GroupPrincipalPolicyRef>>,
) -> (Result<bool, SyncError>, Vec<String>) {
    let folders = [ROOT, TRASH, OLD].map(|id| {
        let said = world.says.get(id).cloned();
        (id, said.unwrap_or_else(|| Some(world.folder(id))))
    });
    let folders = BTreeMap::from(folders);
    let (keys, targets) = (ALICE_.actor.caller_keys(), StringMap::new());
    let (known, signers) = (StringMap::new(), signer_keys_for(&[&ALICE_.actor]));
    let ctx = make_ctx(&ALICE_.actor, &keys, &targets, &known, &signers);
    let people = &mut world.people;
    let mut asked = Vec::new();
    let mut http = DynamicMockHttp::new(|request: &HttpRequest| {
        if !request.url.ends_with(QUERY) {
            return people.send(request).unwrap();
        }
        let body: Value = serde_json::from_slice(&request.body).unwrap();
        let id = body["containerIds"][0].as_str().unwrap().to_owned();
        let answer = folders[id.as_str()].as_ref().map_or_else(
            || {
                json_resp(
                    404,
                    &json!({ "error": "gone", "code": "container_not_found" }),
                )
            },
            |folder| match folder["refused"].as_u64() {
                Some(status) => json_resp(u16::try_from(status).unwrap(), folder),
                None => encode_container_query_response(&[folder]),
            },
        );
        asked.push(id);
        answer
    });
    let mut proven = ProvenDeletions::default();
    let proofs = vec![(SUB.to_owned(), proof.clone())];
    let clock = FixedClock(1_775_200_000_000);
    let mut client = authed_mock_client(&mut http, &clock);
    let mut rng = SplitMixRng(0xDE2);
    let mut held = HeldProjectionCitations::default();
    let mut del_ports = SyncLanePorts::new(
        &mut world.db,
        &mut client,
        &PureRustBulkCrypto,
        &mut rng,
        &mut held,
    );
    let checked = FolderDeletions::new(proofs, UsedHeldCitations::default()).prove(
        &mut del_ports,
        &ctx,
        groups.map(|policies| GroupsNow {
            policies,
            members_id: MEMBERS,
        }),
        &mut proven,
    );
    drop(client);
    drop(http);
    (checked.map(|()| proven.without_grant.contains(SUB)), asked)
}

fn incidents(world: &mut World) -> Vec<String> {
    let incidents = list_security_incidents(&mut world.db, 10).unwrap();
    incidents.into_iter().map(|it| it.operation).collect()
}

/// `proof` proves the folder gone, and the grant goes with it if `drops`. This device asked
/// for the folders `asked`.
fn expect(
    world: &mut World,
    proof: &Value,
    groups: &StringMap<GroupPrincipalPolicyRef>,
    drops: bool,
    asked: &[&str],
) {
    let (checked, asked_for) = check(world, proof, Some(groups));
    assert_eq!(checked.unwrap(), drops);
    assert_eq!(asked_for, asked);
    assert_eq!(incidents(world), [""; 0]);
}

#[test]
fn the_grant_goes_if_the_signer_is_still_an_admin() {
    let mut world = World::new();
    let team = team_of(&[ALICE, CAROL_.user.user_id]);
    for person in [&ALICE_, &CAROL_] {
        let proof = deleted_by(&world, person);
        expect(&mut world, &proof, &team, true, &[]);
    }
    world.read_folder(SUB).unwrap();
    let proof = deleted_by(&world, &CAROL_);
    expect(&mut world, &proof, &team, true, &[]);
}

/// Folders are verified from the root down, so this does not happen. The path of the proof
/// alone would not show what this device knows.
#[test]
fn the_grant_stays_if_a_folder_is_known_without_its_root() {
    let mut world = World::new();
    let proof = deleted_by(&world, &ALICE_);
    let folder = world.folder(TRASH);
    let newest = leaf_bundle(&folder);
    let pin = AccessManifestCheckpoint {
        object_kind: "container".to_owned(),
        organization_id: proof["organizationId"].as_str().unwrap().to_owned(),
        object_id: TRASH.to_owned(),
        epoch: newest["state"]["epoch"].as_i64().unwrap(),
        manifest_hash: newest["manifestHash"].as_str().unwrap().to_owned(),
        updated_at: "2026-04-01T00:00:00.000Z".to_owned(),
    };
    let _ = advance_access_manifest_checkpoint(&mut world.db, &pin).unwrap();
    expect(&mut world, &proof, &team_of(&[ALICE]), false, &[]);
}

#[test]
fn a_change_that_keeps_the_key_keeps_the_grant() {
    let mut world = World::new();
    let proof = deleted_by(&world, &ALICE_);
    let (checked, asked) = check(&mut world, &proof, None);
    assert!(!checked.unwrap());
    assert_eq!(asked, [""; 0]);
}

/// No folder on the path has changed, so nothing but the group shows it.
#[test]
fn the_grant_stays_if_the_signer_has_left_the_group_that_made_them_an_admin() {
    let mut world = World::new();
    let proof = deleted_by(&world, &CAROL_);
    expect(&mut world, &proof, &team_of(&[ALICE]), false, &[]);
    // The last state of a deleted group still lists its members.
    let mut without_team = team_of(&[]);
    let _ = without_team.remove(TEAM);
    expect(&mut world, &proof, &without_team, false, &[]);
}

/// The folder was shared with Dave himself. It is gone, so nobody can take him off it.
#[test]
fn the_grant_stays_if_the_signer_has_left_the_organization() {
    let (mut world, proof) = deleted_by_dave_before(|_| {});
    let mut groups = team_of(&[ALICE, CAROL_.user.user_id]);
    expect(&mut world, &proof, &groups, true, &[]);
    let mut members = groups.get(MEMBERS).unwrap().clone();
    members
        .member_user_ids
        .retain(|id| id != DAVE_.user.user_id);
    let _ = groups.insert(MEMBERS.to_owned(), members);
    expect(&mut world, &proof, &groups, false, &[]);
}

/// Dave deleted the folder as an admin of the one above it, which has a later state now.
fn deleted_by_dave_before(change: impl FnOnce(&mut World)) -> (World, Value) {
    let mut world = World::new();
    world.share_trash_with_dave();
    let proof = deleted_by(&world, &DAVE_);
    change(&mut world);
    world.read_folder(TRASH).unwrap();
    (world, proof)
}

#[test]
fn a_later_state_of_a_folder_above_is_read_once_and_decides() {
    let team = team_of(&[ALICE, CAROL_.user.user_id]);
    let (mut world, proof) = deleted_by_dave_before(|world| world.rekey(TRASH));
    expect(&mut world, &proof, &team, true, &[TRASH]);

    let (mut world, proof) = deleted_by_dave_before(World::take_trash_from_dave);
    expect(&mut world, &proof, &team, false, &[TRASH]);

    // It is not where the proof has it any more.
    let (mut world, proof) = deleted_by_dave_before(|world| world.move_folder(TRASH, OLD));
    expect(&mut world, &proof, &team, false, &[TRASH]);
}

#[test]
fn the_grant_stays_if_the_later_state_cannot_be_read() {
    let team = team_of(&[ALICE, CAROL_.user.user_id]);
    let (mut world, proof) = deleted_by_dave_before(|world| world.rekey(TRASH));
    let refusal = |code: &str| json!({ "refused": 403, "error": "no", "code": code });
    for said in [None, Some(refusal("forbidden"))] {
        let _ = world.says.insert(TRASH, said);
        expect(&mut world, &proof, &team, false, &[TRASH]);
    }
    // The user can do something about this one, and has to hear of it.
    let second_factor = refusal("organization_two_factor_required");
    let _ = world.says.insert(TRASH, Some(second_factor));
    let (checked, _) = check(&mut world, &proof, Some(&team));
    let err = checked.unwrap_err();
    assert!(
        matches!(err, SyncError::HttpStatus(ref http) if http.status == 403),
        "{err:?}"
    );
}

/// The folder has changed twice since. One without its whole history is not valid, but
/// nobody could be removed from the group if that stopped the change.
#[test]
fn the_grant_stays_if_the_server_does_not_show_what_came_in_between() {
    let team = team_of(&[ALICE, CAROL_.user.user_id]);
    let (mut world, proof) = deleted_by_dave_before(|world| {
        world.rekey(TRASH);
        world.rekey(TRASH);
    });
    expect(&mut world, &proof, &team, true, &[TRASH]);
    let mut gap = world.folder(TRASH);
    for level in gap["containerKeks"].as_array_mut().unwrap() {
        level["containerManifestHistory"] = json!([]);
    }
    let _ = world.says.insert(TRASH, Some(gap));
    expect(&mut world, &proof, &team, false, &[TRASH]);

    // The server may be able to show it in a moment.
    let busy = json!({ "refused": 503, "error": "busy", "code": "unavailable" });
    let _ = world.says.insert(TRASH, Some(busy));
    let (checked, _) = check(&mut world, &proof, Some(&team));
    let err = checked.unwrap_err();
    assert!(err.is_transient_failure(), "{err:?}");
}

/// Both histories are signed. An honest server never has two.
#[test]
fn a_later_state_that_does_not_come_from_the_one_in_the_proof_refuses_it() {
    let mut world = World::new();
    let start = world.folder(TRASH);
    world.rekey(TRASH);
    let proof = deleted_by(&world, &ALICE_);
    world.change(TRASH, &start);
    world.rekey(TRASH);
    world.rekey(TRASH);
    world.read_folder(TRASH).unwrap();
    let team = team_of(&[ALICE]);
    let (checked, asked) = check(&mut world, &proof, Some(&team));
    let err = checked.unwrap_err();
    assert!(matches!(err, SyncError::Keying(_)), "{err:?}");
    assert_eq!(asked, [TRASH]);
    assert_eq!(incidents(&mut world), ["container.deletion.verify"]);
}
