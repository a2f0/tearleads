//! The people of [`super::purge_world`], and their team.
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use std::sync::LazyLock;

use serde_json::{Value, json};
use tearleads_core::canonical::StringMap;
use tearleads_core::hash::sha256_bytes;
use zeroize::Zeroizing;

use crate::admin::policy_mutations_ops::{
    GroupPolicyUpdateContext, RemoveGroupMemberInput, build_remove_group_member_policy,
};
use crate::admin::policy_types::{PrincipalSigner, SignedPrincipalPolicyOutput};
use crate::admin_policy_tests::snapshot_from_output;
use crate::admin_roster_vouching_fixtures::{
    ADMIN_GRP, ALICE, CAROL, DAVE, EVE, MEMBER_GRP as TEAM, MockRosterHttp, NOW_ISO, ORG_ID as ORG,
    RosterUser, add_member, init_group,
};
use crate::sync_container_test_helpers::UserActor;
use crate::test_support::TestRng;

use super::hex_lower;
use super::mutations::GroupPrincipalPolicyRef;
use super::mutations::author::{ContainerMutationAuthor, UserEncryptionTarget};

/// A person, as the server knows them and as they sign.
pub(super) struct Person {
    pub(super) user: RosterUser,
    pub(super) actor: UserActor,
}

impl Person {
    pub(super) fn new(seed: u8, user_id: &'static str) -> Self {
        let user = RosterUser::create(&mut TestRng(seed), user_id);
        let target = UserEncryptionTarget {
            user_id: user_id.to_owned(),
            user_device_state_hash: user.chain_state_hash.clone(),
            user_key_epoch: user.key_epoch,
            public_key: user.enc_pk.clone(),
            key_fingerprint: hex_lower(&sha256_bytes(&user.enc_pk)),
        };
        let author = ContainerMutationAuthor {
            organization_id: ORG.to_owned(),
            signer_user_id: user_id.to_owned(),
            signer_device_id: user.device_signer_id(),
            signer_public_key: user.device_sig_pk.clone(),
            signer_secret_key: Zeroizing::new(user.device_sig_sk.clone()),
        };
        let kem_sk = Zeroizing::new(user.enc_sk.clone());
        Self {
            user,
            actor: UserActor {
                author,
                target,
                kem_sk,
            },
        }
    }
}

/// The user of this device.
pub(super) static ALICE_: LazyLock<Person> = LazyLock::new(|| Person::new(31, ALICE));
/// An admin of the team.
pub(super) static CAROL_: LazyLock<Person> = LazyLock::new(|| Person::new(32, CAROL));
/// Not in the team. `World::share_trash_with_dave` lets him delete.
pub(super) static DAVE_: LazyLock<Person> = LazyLock::new(|| Person::new(33, DAVE));
/// Has access to nothing.
pub(super) static EVE_: LazyLock<Person> = LazyLock::new(|| Person::new(34, EVE));

/// The team as Alice founded it, and after she had added Carol.
fn team_states() -> [SignedPrincipalPolicyOutput; 2] {
    let (alice, carol) = (&ALICE_.user, &CAROL_.user);
    let signer = alice.root_signer();
    let mut rng = TestRng(51);
    let first = init_group(&mut rng, &signer, TEAM, alice);
    let second = add_member(
        &mut rng,
        &signer,
        &first,
        &[(alice, "admin")],
        (carol, "admin"),
        &alice.enc_sk,
    );
    [first, second]
}

/// Alice removes Carol from the team. The folders do not say so yet.
pub(super) fn remove_carol(people: &mut MockRosterHttp) {
    let (alice, carol) = (&ALICE_.user, &CAROL_.user);
    let [first, second] = team_states();
    let members = [alice, carol].map(|person| person.projection("admin"));
    let removal = RemoveGroupMemberInput {
        admin_group_id: ADMIN_GRP,
        context: GroupPolicyUpdateContext {
            current: &snapshot_from_output(&second, members.to_vec(), vec![]),
            external_authority: None,
            signed_at: NOW_ISO,
            container_mutations: None,
        },
        removed_user_id: CAROL,
        remaining_member_targets: &[alice.target()],
    };
    let signer = alice.root_signer();
    let third = build_remove_group_member_policy(&mut TestRng(53), &signer, &removal).unwrap();
    people.register_policy("group", TEAM, &[&first, &second, &third]);
}

/// Carol adds Dave to the team with her device. The folders do not say so yet.
pub(super) fn carol_adds_dave(people: &mut MockRosterHttp) {
    let [alice, carol, dave] = [&ALICE_, &CAROL_, &DAVE_].map(|person| &person.user);
    let [first, second] = team_states();
    let device_id = carol.device_signer_id();
    let signer = PrincipalSigner {
        device_id: &device_id,
        signing_public_key: &carol.device_sig_pk,
        signing_secret_key: &carol.device_sig_sk,
        ..carol.root_signer()
    };
    let members = [(alice, "admin"), (carol, "admin")];
    let added = (dave, "member");
    let third = add_member(
        &mut TestRng(54),
        &signer,
        &second,
        &members,
        added,
        &carol.enc_sk,
    );
    people.register_policy("group", TEAM, &[&first, &second, &third]);
}

/// The server's answers about people and groups, and the team as it is.
pub(super) fn people_and_team() -> (MockRosterHttp, GroupPrincipalPolicyRef) {
    let mut people = MockRosterHttp::new();
    for person in [&ALICE_, &CAROL_, &DAVE_, &EVE_] {
        people.register_user(&person.user);
    }
    let [first, second] = team_states();
    people.register_policy("group", TEAM, &[&first, &second]);
    let key = &second.request_json["state"]["encapsulationPublicKey"];
    let team = GroupPrincipalPolicyRef {
        principal_id: TEAM.to_owned(),
        version: second.head.version,
        key_epoch: second.head.key_epoch,
        state_hash: second.head.state_hash.clone(),
        key_fingerprint: second.head.key_fingerprint.clone(),
        encapsulation_public_key_b64: key.as_str().unwrap().to_owned(),
        member_user_ids: vec![ALICE.to_owned(), CAROL.to_owned()],
        member_identities: StringMap::new(),
        historical_heads: Vec::new(),
    };
    (people, team)
}

pub(super) fn hash_of(bundle: &Value) -> String {
    bundle["manifestHash"].as_str().unwrap().to_owned()
}

/// Cuts the note's earlier states as the API does: down to the one that the device
/// names, or none of them if that is the head.
pub(super) fn served_proof(proof: &Value, query: &str, hides_history: bool) -> Value {
    let mut served = proof.clone();
    let known = query.strip_prefix("?documentCheckpointManifestHash=");
    let earlier = proof["documentManifestPredecessors"].as_array().unwrap();
    let hashes: Vec<String> = earlier.iter().map(hash_of).collect();
    let count = match known {
        None if hides_history => 0,
        None => earlier.len(),
        Some(head) if head == hash_of(&proof["documentManifest"]) => 0,
        Some(known) => hashes
            .iter()
            .position(|hash| hash == known)
            .map_or(earlier.len(), |at| at + 1),
    };
    served["documentManifestPredecessors"] = json!(earlier[..count]);
    served
}
