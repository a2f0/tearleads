//! An unpinned signer must match what earlier signed states name for that user.
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use serde_json::{Value, json};
use tearleads_client::ports::{HttpPort, HttpRequest, HttpResponse, PortError};
use tearleads_client::repos::identity_pins::get_effective_user_identity_pin as pin_of;
use tearleads_core::canonical::StringMap;
use tearleads_core::identity::user_identity_bundle_fingerprint;
use tearleads_core::keying::KeyingVerificationCode;
use zeroize::Zeroizing;

use crate::admin::group_commit::GroupCommitChange;
use crate::admin::tests::admin_group_commit_fixtures::{ALICE, BOB, ORG, SIGNED_AT, TEAM};
use crate::sync::tests::sync_container_query_helpers::{
    encode_container_query_response, share_container_to,
};
use crate::sync::tests::sync_container_stale_projection_helpers::{assert_refused, folder_in};
use crate::sync::tests::sync_container_test_helpers::{
    SplitMixRng, UserActor, authed_mock_client, make_root_plan, signer_keys_for,
};
use crate::sync::tests::sync_transport_tests::json_resp;
use crate::test_support::TestRng;

use crate::sync::SyncError;
use crate::sync::documents::document_link_set_authority_tests::policies_served;
use crate::sync::mutations::projection_signers::Signatures;
use crate::sync::mutations::{
    ContainerShareRecipient, GroupPrincipalPolicyRef, rebase_container_writer_projection,
};
use crate::sync::proj::projections_wire::HeldProjectionCitations;
use crate::sync::runner::executor_trust::fetch_and_verify_container_projection;
use crate::sync::steps::repair::step_recipient_refresh_fixtures::{
    CLOCK, policy_answer, remove, team_of,
};
use crate::sync::steps::repair::step_recipient_refresh_identity_tests::{
    Here, above_and_below_before, identity, introduce_signer, root_key_of,
};
use crate::sync::steps::repair::step_recipient_refresh_tests::{asks_below, needs_a_key_below};
use crate::sync::steps::repair::step_recipient_refresh_user_tests::answer;
use crate::sync::trust::held_people::HeldPeople;
use crate::sync::trust::held_people_fixtures::{
    FOLDER, Person, Policies, rekeyed_by, rekeyed_in, shared_by, two_danas,
};
use crate::sync::trust::named_identity::UnstoredIdentity;
use crate::sync::trust::parse::auth_parse::UserIdentityResponseWire;
use crate::sync::trust::served_organization_server::{dishonest_server, promote, sync};
use crate::sync::trust::served_organization_tests::{
    DOCUMENT, FOLDER as ROOT, HOME, World, document_in,
};
use crate::sync::trust::vouched_users::VouchedUsers;

const ORIGIN: &str = "https://api.tearleads.test";
const MISMATCH: KeyingVerificationCode = KeyingVerificationCode::HashMismatch;

/// Bob, and somebody whom the server made up with his ID.
pub(in crate::sync) fn two_bobs() -> [UserActor; 2] {
    let rng = &mut TestRng(51);
    [0, 1].map(|_| UserActor::new(rng, ORG, BOB, "root"))
}

/// The group as it is now, and what the server answers if it is asked for it.
pub(in crate::sync) struct Group {
    pub(in crate::sync) policy: GroupPrincipalPolicyRef,
    pub(in crate::sync) served: StringMap<Value>,
}

impl Group {
    pub(in crate::sync) fn policies(&self) -> Policies {
        StringMap::from([(TEAM.to_owned(), self.policy.clone())])
    }

    /// The answer of a server that says that Bob is `person`.
    pub(in crate::sync) fn answer(
        &self,
        person: &UserActor,
        request: &HttpRequest,
    ) -> Option<HttpResponse> {
        policy_answer(&self.served, request).or_else(|| introduce_signer(person, request))
    }

    /// The folder `id` of Alice, which she has shared with the group.
    pub(in crate::sync) fn folder(&self, id: &str, alice: &UserActor) -> Value {
        let root = make_root_plan(&mut TestRng(5), ORG, id, alice).writer_projection;
        let recipient = ContainerShareRecipient::Group {
            policy: &self.policy,
            access_level: "write",
        };
        share_container_to(&mut SplitMixRng(9), &root, alice, &recipient, SIGNED_AT).0
    }
}

impl Here {
    fn change_group(&mut self, step: &str, change: &GroupCommitChange) -> Group {
        let commit = self.org.author(step, TEAM, change).unwrap();
        self.org.apply(&commit);
        Group {
            policy: team_of(&mut self.org),
            served: policies_served(&mut self.org),
        }
    }

    /// Alice makes a group and puts `bob` in it.
    pub(in crate::sync) fn group_with(&mut self, bob: &UserActor) -> Group {
        let payload_ciphertext = "sealed-name".to_owned();
        let _ = self.change_group("create", &GroupCommitChange::Create { payload_ciphertext });
        let (signing, recovery) = (&bob.author.signer_public_key, &bob.target.public_key);
        let addition = GroupCommitChange::AddUser {
            user_id: BOB.to_owned(),
            identity_bundle_fingerprint: user_identity_bundle_fingerprint(
                ORIGIN, BOB, signing, recovery,
            ),
        };
        self.change_group("add-bob", &addition)
    }
}

/// The folder is shared with Dana, and she changes it right after that.
#[test]
fn nobody_signs_for_somebody_whom_a_folder_is_shared_with() {
    let mut here = Here::new();
    let [dana, invented] = two_danas(ORG);
    let folder = here.folder_shared_with(&dana.actor);
    let [honest, forged] = [&dana, &invented]
        .map(|signer| rekeyed_by(&signer.actor, &folder, [&here.alice, &signer.actor]));
    for _ in 1..=2 {
        let refused = here.read(&forged, |request| invented.introduce(request));
        assert_refused("forged", refused, MISMATCH);
        here.assert_knows_nothing_of(dana.id(), "forged");
        assert_eq!(here.incidents().len(), 1);
    }
    // The server can also tell the truth about her and lie about the folder.
    assert!(
        here.read(&forged, |request| dana.introduce(request))
            .is_err()
    );
    here.assert_knows_nothing_of(dana.id(), "real identity");

    here.read(&honest, |request| dana.introduce(request))
        .unwrap();
    assert_eq!(here.stored_key(dana.id()), Some(root_key_of(&dana.who)));
}

/// The folder is shared with a group, and Bob is in that.
#[test]
fn nobody_signs_for_somebody_in_a_group_that_a_folder_is_shared_with() {
    let mut here = Here::new();
    let [bob, invented] = two_bobs();
    let group = here.group_with(&bob);
    let folder = group.folder(FOLDER, &here.alice);
    let [honest, forged] =
        [&bob, &invented].map(|it| rekeyed_in(&group.policies(), it, &folder, &[&here.alice]));

    let refused = here.read(&forged, |request| group.answer(&invented, request));
    assert_refused("forged", refused, MISMATCH);
    here.assert_knows_nothing_of(BOB, "forged");

    here.read(&honest, |request| group.answer(&bob, request))
        .unwrap();
    assert!(here.stored_key(BOB).is_some());
}

/// The folder above gets a new key, and the server asks for one of the folder below. That one
/// is shared with Dana, and she is said to have changed it.
#[test]
fn nobody_signs_for_somebody_whom_a_folder_below_is_shared_with() {
    let mut here = Here::new();
    let [dana, invented] = two_danas(ORG);
    let (above, below) = above_and_below_before(&dana.actor.target, &here.alice);
    let [honest, forged] = [&dana, &invented].map(|signer| {
        let change = rekeyed_by(&signer.actor, &below, [&here.alice, &signer.actor]);
        rebase_container_writer_projection(&change, &above).unwrap()
    });
    let mut repair = |person: &Person, folder: &Value| {
        let reads = |request: &HttpRequest| {
            if asks_below(request) {
                return Some(encode_container_query_response(&[folder]));
            }
            person.introduce(request)
        };
        let done = here.repair(&above, reads, needs_a_key_below);
        (done, here.stored_key(dana.id()))
    };
    let (refused, stored) = repair(&invented, &forged);
    assert_eq!((refused.writes.len(), stored), (1, None));
    assert_refused("forged", refused.result, MISMATCH);

    let (done, stored) = repair(&dana, &honest);
    assert_eq!(done.writes.len(), 2, "{:?}", done.result);
    assert_eq!(stored, Some(root_key_of(&dana.who)));
}

/// The server makes up Erin, who shares the folder with a Dana whom it made up as well. What
/// the last change rests on is all in order, except that this is not Erin.
#[test]
fn a_made_up_person_does_not_vouch_for_the_next_one() {
    let mut here = Here::new();
    let [_, dana] = two_danas(ORG);
    let rng = &mut TestRng(51);
    let [erin, invented] = [0, 1].map(|_| UserActor::new(rng, ORG, "erin", "root"));
    let folder = here.folder_shared_with(&erin);
    // Alice's key opens the folder for the planner here, as in `rekeyed_by`.
    let sharer = UserActor {
        author: invented.author.clone(),
        target: here.alice.target.clone(),
        kem_sk: here.alice.kem_sk.clone(),
    };
    let recipient = ContainerShareRecipient::User {
        target: &dana.actor.target,
        access_level: "write",
    };
    let rng = &mut SplitMixRng(10);
    let (passed_on, _) = share_container_to(rng, &folder, &sharer, &recipient, SIGNED_AT);
    let readers = [&here.alice, &erin, &dana.actor];
    let forged = rekeyed_in(&StringMap::new(), &dana.actor, &passed_on, &readers);

    let refused = here.read(&forged, |request| {
        introduce_signer(&invented, request).or_else(|| dana.introduce(request))
    });
    assert_refused("in a row", refused, MISMATCH);
    here.assert_knows_nothing_of("erin", "in a row");
    here.assert_knows_nothing_of(dana.id(), "in a row");
}

/// The server makes a document of its own in a folder that Alice shared with Dana.
#[test]
fn nobody_makes_a_document_for_somebody_whom_its_folder_is_shared_with() {
    let mut here = Here::new();
    let [dana, invented] = two_danas(ORG);
    let folder = here.folder_shared_with(&dana.actor);
    let [honest, forged] = [&dana, &invented].map(|it| document_in(&it.actor, &folder));

    let refused = here.read_document(&forged, &invented);
    assert_refused("forged", refused, MISMATCH);
    here.assert_knows_nothing_of(dana.id(), "forged");

    here.read_document(&honest, &dana).unwrap();
    assert_eq!(here.stored_key(dana.id()), Some(root_key_of(&dana.who)));
}

/// Alice writes a note, or changes one, on a device that has never heard of Dana. The server
/// changed the folder before that, so that it has the key.
#[test]
fn no_text_is_sent_to_a_folder_that_a_made_up_person_changed() {
    for document_id in [None, Some(DOCUMENT)] {
        let mut world = World::new();
        world.write_note(document_id);
        let [dana, invented] = two_danas(HOME);
        let shared = shared_by(&world.alice, ROOT, &dana.actor);
        for person in [&invented, &dana] {
            let readers = [&world.alice, &person.actor];
            let folder = rekeyed_by(&person.actor, &shared, readers);
            let document = document_id.map(|_| document_in(&world.alice, &folder));
            let server = |request: &HttpRequest| {
                let answer = person.introduce(request);
                answer.unwrap_or_else(|| {
                    dishonest_server(&Value::Null, &folder, document.as_ref(), request)
                })
            };
            let (sent, result) = if document.is_some() {
                sync(&mut world, server)
            } else {
                promote(&mut world, server)
            };
            let is_write = |url: &str| url.ends_with("/documents") || url.ends_with("/sync");
            let writes = sent.iter().filter(|request| is_write(&request.url)).count();
            let stored = pin_of(&mut world.db, ORIGIN, Some(HOME), dana.id()).unwrap();
            if person.who.hash1 == dana.who.hash1 {
                // The note goes out without anybody doing anything about it.
                assert!(writes > 0, "{document_id:?}: {result:?}");
                assert!(stored.is_some(), "{document_id:?}");
                continue;
            }
            assert_eq!(writes, 0, "{document_id:?}: {result:?}");
            assert_refused("invented", result, MISMATCH);
            assert!(stored.is_none(), "{document_id:?}");
            assert_eq!(world.queued_edits(), 1, "{document_id:?}");
        }
    }
}

/// Bob signed a state and was removed from the group after that.
#[test]
fn somebody_who_has_left_since_is_accepted() {
    let mut here = Here::new();
    let [bob, _] = two_bobs();
    let before = here.group_with(&bob);
    let folder = before.folder(FOLDER, &here.alice);
    let folder = rekeyed_in(&before.policies(), &bob, &folder, &[&here.alice]);
    let after = here.change_group("remove-bob", &remove(BOB));
    assert!(after.policy.member_user_ids.iter().all(|id| id != BOB));
    let folder = rekeyed_in(&after.policies(), &here.alice, &folder, &[&here.alice]);

    here.read(&folder, |request| after.answer(&bob, request))
        .unwrap();
    assert!(here.stored_key(BOB).is_some());
}

/// The folder names the devices that Dana had when she signed, and they have changed since.
#[test]
fn somebody_whose_devices_have_changed_since_is_accepted() {
    let mut here = Here::new();
    let [dana, _] = two_danas(ORG);
    let folder = here.folder_shared_with(&dana.actor);
    let folder = rekeyed_by(&dana.actor, &folder, [&here.alice, &dana.actor]);
    here.read(&folder, |request| {
        answer(&dana.who, true, request).or_else(|| dana.introduce(request))
    })
    .unwrap();
    assert_eq!(here.stored_key(dana.id()), Some(root_key_of(&dana.who)));
}

/// Dana signed with her root key, which takes none of her devices to check. The folder names
/// them all the same.
#[test]
fn somebody_who_signed_with_their_root_key_is_accepted() {
    let mut here = Here::new();
    let [mut dana, _] = two_danas(ORG);
    let folder = here.folder_shared_with(&dana.actor);
    let author = &mut dana.actor.author;
    author.signer_device_id = "root".to_owned();
    author.signer_public_key = dana.who.root_sign_pk.clone();
    author.signer_secret_key = Zeroizing::new(dana.who.root_sign_priv.clone());
    let folder = rekeyed_by(&dana.actor, &folder, [&here.alice, &dana.actor]);
    here.read(&folder, |request| dana.introduce(request))
        .unwrap();
    assert_eq!(here.stored_key(dana.id()), Some(root_key_of(&dana.who)));
}

/// Alice signed the first two states and Dana the third.
#[test]
fn what_people_say_of_themselves_does_not_count() {
    let here = Here::new();
    let [dana, _] = two_danas(ORG);
    let folder = here.folder_shared_with(&dana.actor);
    let folder = rekeyed_by(&dana.actor, &folder, [&here.alice, &dana.actor]);
    let (signers, none) = (
        signer_keys_for(&[&here.alice, &dana.actor]),
        StringMap::new(),
    );
    let wire = crate::sync::mutations::projection_verify::ContainerProjectionWire::from_wire;
    let signed = Signatures::of_container(wire(&folder), &signers, &none).unwrap();
    for user in [ALICE, dana.id()] {
        assert_eq!(signed.named_by_others(user, &none).len(), 1, "{user}");
    }
    assert!(signed.made_a_root(ALICE) && !signed.made_a_root(dana.id()));

    // Whoever makes a folder in another one was named there.
    let below = folder_in(&mut TestRng(8), &folder, "ctr-below", &dana.actor);
    let signed = Signatures::of_container(
        crate::sync::mutations::projection_verify::ContainerProjectionWire::from_wire(&below),
        &signers,
        &none,
    )
    .unwrap();
    assert!(signed.signers().contains(dana.id()) && !signed.made_a_root(dana.id()));
}

/// A group can come from the app, which does not say who its members are.
#[test]
fn somebody_whom_nothing_names_is_refused() {
    let mut here = Here::new();
    let [bob, _] = two_bobs();
    let group = here.group_with(&bob);
    let folder = group.folder(FOLDER, &here.alice);
    let folder = rekeyed_in(&group.policies(), &bob, &folder, &[&here.alice]);
    let signers = signer_keys_for(&[&here.alice, &bob]);
    let signed = [Signatures::of_container(
        crate::sync::mutations::projection_verify::ContainerProjectionWire::from_wire(&folder),
        &signers,
        &group.policies(),
    )
    .unwrap()];
    let served = identity(
        ORIGIN,
        BOB,
        &bob.author.signer_public_key,
        &bob.author.signer_secret_key,
        &bob.target.public_key,
    );
    let person = UnstoredIdentity::served_for_org(
        ORIGIN,
        Some(ORG.to_owned()),
        BOB,
        UserIdentityResponseWire::from_wire(&served),
        SIGNED_AT,
    )
    .unwrap();
    let held = HeldPeople::of(person);

    let vouched = VouchedUsers::compared(Some(ORG), &signed, &held, &group.policies()).unwrap();
    assert!(vouched.contains_in(Some(ORG), BOB));
    let silent = GroupPrincipalPolicyRef {
        member_identities: tearleads_core::canonical::StringMap::new(),
        ..group.policy.clone()
    };
    let silent = StringMap::from([(TEAM.to_owned(), silent)]);
    let refused = VouchedUsers::compared(Some(ORG), &signed, &held, &silent).map(drop);
    assert_refused("silent", refused, MISMATCH);

    // Nobody can have named whoever made a root folder, but that says nothing for another one.
    let own = make_root_plan(&mut TestRng(6), ORG, "ctr-own", &bob).writer_projection;
    let own = [Signatures::of_container(
        crate::sync::mutations::projection_verify::ContainerProjectionWire::from_wire(&own),
        &signers,
        &silent,
    )
    .unwrap()];
    assert!(VouchedUsers::compared(Some(ORG), &own, &held, &silent).is_ok());
    let both = own.into_iter().chain(signed).collect::<Vec<_>>();
    let refused = VouchedUsers::compared(Some(ORG), &both, &held, &silent).map(drop);
    assert_refused("beside his own", refused, MISMATCH);
}

/// Serves `folder`, and fails once when it is asked for `path`.
struct FailsOnce<'a> {
    path: &'a str,
    failure: Option<Result<HttpResponse, PortError>>,
    folder: &'a Value,
    signer: &'a Person,
}

impl HttpPort for FailsOnce<'_> {
    fn send(&mut self, request: &HttpRequest) -> Result<HttpResponse, PortError> {
        if request.url.contains(self.path)
            && let Some(failure) = self.failure.take()
        {
            return failure;
        }
        let signer = self.signer.introduce(request);
        Ok(signer.unwrap_or_else(|| encode_container_query_response(&[self.folder])))
    }
}

/// The server is overloaded, or the connection is lost, while this device asks who Dana is.
/// That says nothing against her, so the next read accepts the folder that she changed.
#[test]
fn a_signer_who_cannot_be_read_now_is_read_again() {
    let [dana, _] = two_danas(ORG);
    for path in ["/auth/user-identity/", "/auth/device-states/"] {
        for status in [Some(403), Some(429), Some(503), None] {
            let case = format!("{path} {status:?}");
            let mut here = Here::new();
            let folder = here.folder_shared_with(&dana.actor);
            let folder = rekeyed_by(&dana.actor, &folder, [&here.alice, &dana.actor]);
            let mut server = FailsOnce {
                path,
                failure: Some(match status {
                    Some(status) => Ok(json_resp(status, &json!({ "error": "try later" }))),
                    None => Err(PortError::Network("lost".to_owned())),
                }),
                folder: &folder,
                signer: &dana,
            };
            let mut read = |here: &mut Here| {
                fetch_and_verify_container_projection(
                    &mut here.lane,
                    &mut here.org.storage,
                    &mut authed_mock_client(&mut server, &CLOCK),
                    &mut HeldProjectionCitations::default(),
                    FOLDER,
                    SIGNED_AT,
                )
                .map(drop)
            };
            let failed = read(&mut here);
            assert!(
                matches!(failed, Err(SyncError::HttpStatus(_) | SyncError::Port(_))),
                "{case}: {failed:?}"
            );
            here.assert_knows_nothing_of(dana.id(), &case);
            read(&mut here).unwrap();
            let stored = here.stored_key(dana.id());
            assert_eq!(stored, Some(root_key_of(&dana.who)), "{case}");
            assert_eq!(here.incidents(), [], "{case}");
        }
    }
}

/// The folder names Erin's devices, and the server says that there are none.
#[test]
fn somebody_without_the_devices_that_a_folder_names_is_refused() {
    let erin = UserActor::new(&mut TestRng(51), ORG, "erin", "root");
    let mut here = Here::new();
    let folder = here.folder_shared_with(&erin);
    let folder = rekeyed_by(&erin, &folder, [&here.alice, &erin]);
    let refused = here.read(&folder, |request| introduce_signer(&erin, request));
    assert_refused("no devices", refused, MISMATCH);
    here.assert_knows_nothing_of("erin", "no devices");
    assert_eq!(here.incidents().len(), 1);
}
