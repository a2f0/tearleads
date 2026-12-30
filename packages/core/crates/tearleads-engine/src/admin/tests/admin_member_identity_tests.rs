#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

//! A group's key goes to the identity that the signed policy names for a member,
//! and to no other that the server answers with.

use super::admin_group_commit_fixtures::{TEAM, request_of};
use super::admin_invented_identity_fixtures::{Team, opens, refuses_dave, unwrap_keys};
use super::admin_roster_vouching_fixtures::{
    ADMIN_GRP, ALICE, CAROL, DAVE, NOW_ISO, ORG_ID, RosterUser,
};
use crate::admin::group_commit::{
    AuthoredGroupCommit, GroupCommitChange, GroupCommitInput, author_group_commit,
};
use crate::admin::member_key_look::UnfinishedKeyLook;
use crate::admin::personal_org_rotation::{
    OrgRotationContext, PersonalOrgRotationActor, RotationPorts,
};
use crate::admin::policy_types::PrincipalSigner;
use crate::admin::shared_org_rotation::{KeyLookState, rotate_stale_shared_org_groups};
use crate::blobs::PureRustBulkCrypto;
use crate::sync::SyncError;
use crate::sync::ids::OrganizationId;
use crate::sync::projections_wire::HeldProjectionCitations;
use crate::sync::recipient_checkpoints::RecipientCheckpoints;
use crate::test_support::TestRng;

/// Removes Carol, which gives the team a new key.
fn remove_carol(team: &mut Team) -> Result<AuthoredGroupCommit, SyncError> {
    author(team, TEAM, &remove(CAROL))
}

fn remove(user_id: &str) -> GroupCommitChange {
    let user_id = user_id.to_owned();
    GroupCommitChange::RemoveUser { user_id }
}

/// Authors a change, with the devices of everybody in the team but whom it removes.
fn author(
    team: &mut Team,
    group_id: &str,
    change: &GroupCommitChange,
) -> Result<AuthoredGroupCommit, SyncError> {
    let mut targets = Vec::new();
    for id in [ALICE, CAROL, DAVE] {
        if *change != remove(id) {
            targets.push((id.to_owned(), team.resolve(id)));
        }
    }
    let checkpoints = RecipientCheckpoints::load_with_identities(&mut team.db)?;
    author_group_commit(
        &mut team.db,
        &mut TestRng(99),
        &PrincipalSigner {
            checkpoints,
            ..team.alice.root_signer()
        },
        &GroupCommitInput {
            organization_id: ORG_ID,
            organization_state_hash: &team.directory.head.state_hash,
            group_id,
            change,
            user_targets: &targets.into_iter().collect(),
            caller_keys: &unwrap_keys(&team.alice),
            signed_at: NOW_ISO,
            without_grant: &tearleads_core::canonical::StringSet::new(),
        },
    )
}

#[test]
fn a_new_group_key_goes_to_the_identity_that_the_signed_entry_names() {
    let mut team = Team::new("identity-wrap-honest");
    team.serve_dave(false);
    let commit = remove_carol(&mut team).unwrap();
    let policy = &request_of(&commit)["groupPolicy"];
    assert!(opens(&team.dave, policy));
    assert!(!opens(&team.invented, policy) && !opens(&team.carol, policy));
}

#[test]
fn no_group_key_goes_to_an_identity_that_the_server_invents() {
    let mut team = Team::new("identity-wrap-invented");
    team.serve_dave(true);
    match remove_carol(&mut team) {
        Err(err) => assert!(refuses_dave(&err), "{err}"),
        Ok(commit) => {
            let policy = &request_of(&commit)["groupPolicy"];
            panic!(
                "signed epoch {} for the entry {}; the server opens the new key: {}; Dave: {}",
                policy["state"]["keyEpoch"],
                policy["projection"][1],
                opens(&team.invented, policy),
                opens(&team.dave, policy),
            );
        }
    }
}

/// Adds Dave to the group, as the identity that the server answers with. He gets the
/// key as himself, and an invented one is refused.
fn dave_joins_only_as_himself(mut team: Team, group_id: &str, invented: bool) {
    team.serve_dave(invented);
    let dave = if invented { &team.invented } else { &team.dave };
    let change = GroupCommitChange::AddUser {
        user_id: DAVE.to_owned(),
        identity_bundle_fingerprint: dave.bundle_fp.clone(),
    };
    let joined = author(&mut team, group_id, &change);
    if invented {
        let err = joined.unwrap_err();
        assert!(refuses_dave(&err), "{err}");
    } else {
        let commit = joined.unwrap();
        let policy = &request_of(&commit)["groupPolicy"];
        assert!(opens(&team.dave, policy) && !opens(&team.invented, policy));
    }
}

/// The caller names the identity of a user it adds. Dave is in Members already, so it
/// has to be the one that an administrator signed for him there.
#[test]
fn a_member_joins_another_group_only_as_the_identity_that_members_names() {
    for invented in [false, true] {
        dave_joins_only_as_himself(Team::new("identity-wrap-joins"), ADMIN_GRP, invented);
    }
}

/// An install that holds another identity for Dave can give the team no new key while
/// he is in it. It can remove him, and whoever has his own keys can add him again.
#[test]
fn a_member_with_an_invented_identity_can_be_removed_and_added_again_elsewhere() {
    let mut team = Team::new("identity-wrap-leaves");
    team.serve_dave(true);
    let _ = team.resolve(DAVE);
    let commit = author(&mut team, TEAM, &remove(DAVE)).unwrap();
    let policy = &request_of(&commit)["groupPolicy"];
    assert!(opens(&team.alice, policy) && opens(&team.carol, policy));
    assert!(!opens(&team.invented, policy) && !opens(&team.dave, policy));

    for invented in [false, true] {
        let elsewhere = Team::without_dave("identity-wrap-returns");
        dave_joins_only_as_himself(elsewhere, TEAM, invented);
    }
}

/// A rotation takes the members' identities from the pins, and this install has pinned
/// what the server said of Dave. The key that the server claims for him is a later one
/// than the groups have, so the rotation starts without anybody asking for it.
#[test]
fn a_rotation_gives_no_group_key_to_an_invented_identity_pinned_earlier() {
    let mut team = Team::new("identity-wrap-rotation");
    team.serve_dave(true);
    for member in [CAROL, DAVE] {
        let _ = team.resolve(member);
    }
    let root = copy_of_root(&team.alice);
    let actor = PersonalOrgRotationActor {
        user_id: ALICE,
        root_signing_public_key: &root.0,
        root_recovery_public_key: &root.2,
        signer_device_id: "root",
        device_id: None,
        signer_signing_public_key: &root.0,
        signer_signing_secret_key: &root.1,
        user_secret_keys_by_fingerprint: unwrap_keys(&team.alice).user_secret_keys_by_fingerprint,
    };
    let (db, mut client) = team.session();
    let mut look = UnfinishedKeyLook::default();
    let mut citations = HeldProjectionCitations::default();
    let mut rng = TestRng(97);
    let mut state = KeyLookState::Unfinished;
    for _ in 0..8 {
        let mut ports = RotationPorts {
            storage: db,
            client: &mut client,
            crypto: &PureRustBulkCrypto,
            rng: &mut rng,
            held: &mut citations,
        };
        let rotated = rotate_stale_shared_org_groups(
            &mut ports,
            &mut look,
            &OrgRotationContext {
                actor: &actor,
                organization_id: OrganizationId::new(ORG_ID),
                now_ms: 1_775_100_000_000,
                now_iso: NOW_ISO,
            },
        )
        .unwrap();
        state = rotated.state;
        if !matches!(state, KeyLookState::Unfinished) {
            break;
        }
    }
    let sent = team.server.sent.iter().map(|body| &body["groupPolicy"]);
    let given: Vec<bool> = sent.map(|policy| opens(&team.invented, policy)).collect();
    assert!(
        given.is_empty(),
        "the server opens the keys sent: {given:?}"
    );
    let KeyLookState::Refused(refusals) = state else {
        panic!("expected Dave's group to be refused, got {state:?}");
    };
    assert!(
        refusals.iter().any(|r| r.user_id.as_deref() == Some(DAVE)),
        "{refusals:?}"
    );
}

/// Root keys: signing public, signing secret, recovery public.
fn copy_of_root(user: &RosterUser) -> (Vec<u8>, Vec<u8>, Vec<u8>) {
    let root = &user.root;
    (
        root.signing_public_key.clone(),
        root.signing_secret_key.to_vec(),
        root.recovery_public_key.clone(),
    )
}
