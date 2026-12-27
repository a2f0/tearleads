//! Whom a rotation may wrap a group's new key to.
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use tearleads_client::repos::identity_pins::{
    IdentityPinProvenance, upsert_trusted_user_identity_pin,
};
use tearleads_client::repos::incidents::list_security_incidents;
use tearleads_client::repos::org_identity_pins::get_effective_user_identity_pin;

use crate::admin::policy_types::PrincipalHeadRef;
use crate::admin::roster_vouching::RosterRecipientAdmission;
use crate::admin::shared_org_rotation::{KeyLookState, ROTATION_OPERATION};
use crate::admin::shared_org_rotation_members::pin_of_admitted;
use crate::admin_roster_vouching_fixtures::RosterUser;
use crate::admin_shared_org_rotation_fixtures::{
    ADMIN_GRP, ALICE, CAROL, DAVE, Failure, FounderPin, MEMBER_GRP, Member, ORG_ID, ORIGIN,
    SharedOrg,
};
use crate::admin_shared_org_rotation_folder_fixtures::{FOLDER, OrgWithFolders};
use crate::admin_shared_org_rotation_history_fixtures::{ManyRng, STATES_PER_PAGE};
use crate::sync::SyncError;
use crate::test_support::TestRng;

const LINK: Option<IdentityPinProvenance> = Some(IdentityPinProvenance::Link);
const ON_SIGHT: Option<IdentityPinProvenance> = Some(IdentityPinProvenance::Observed);

/// Alice, Bob, Carol and Dave. Carol's key changed, and Bob's install knows
/// Dave by `daves_pin`.
fn org(
    rng: &mut TestRng,
    founder_pin: IdentityPinProvenance,
    daves_pin: Option<IdentityPinProvenance>,
) -> SharedOrg {
    let (mut carol, mut phone) = RosterUser::create_with_device(rng, CAROL);
    let dave = RosterUser::create(rng, DAVE);
    let members = [
        Member {
            user: &carol,
            pin: LINK,
        },
        Member {
            user: &dave,
            pin: daves_pin,
        },
    ];
    let mut org = SharedOrg::create_trusting(rng, &members, &FounderPin::Hers(founder_pin));
    carol.renew_key(rng, &mut phone);
    org.http.show_user(&carol);
    org
}

/// Alice, Bob and Dave, whom Bob's install knows by `daves_pin`.
fn org_with_dave(rng: &mut TestRng, daves_pin: IdentityPinProvenance) -> (RosterUser, SharedOrg) {
    let dave = RosterUser::create(rng, DAVE);
    let member = Member {
        user: &dave,
        pin: Some(daves_pin),
    };
    let org = SharedOrg::create(rng, &[member]);
    (dave, org)
}

/// Runs until the rotation ends with a refusal that is about Dave, and returns it.
fn refusal(org: &mut SharedOrg, rng: &mut TestRng) -> String {
    let (rotated, refusals) = org.rotate_what_is_possible(rng);
    assert_eq!(rotated, [""; 0]);
    assert_eq!(refusals.len(), 1);
    assert_eq!(refusals[0].group_id(), Some(MEMBER_GRP));
    assert_eq!(refusals[0].user_id.as_deref(), Some(DAVE));
    refusals[0].error.to_string()
}

/// Bob has verified Alice, who added Dave.
#[test]
fn a_verified_administrator_vouches_for_the_members_they_added() {
    for daves_pin in [None, ON_SIGHT] {
        let mut rng = TestRng(111);
        let mut org = org(&mut rng, IdentityPinProvenance::Link, daves_pin);

        assert_eq!(org.rotate_all(&mut rng), [MEMBER_GRP]);
        assert_eq!(org.http.wrapped_epoch(MEMBER_GRP, CAROL), 2);
        let pin =
            get_effective_user_identity_pin(&mut org.bob_device.db, ORIGIN, Some(ORG_ID), DAVE)
                .unwrap()
                .unwrap();
        assert_eq!(pin.provenance, IdentityPinProvenance::Observed);
    }
}

/// Bob's install holds an old state of the organization, and more states than the
/// API sends in one answer came after it. Dave needs the history of `Members` too.
#[test]
fn a_long_history_is_read_to_its_end() {
    let mut rng = TestRng(119);
    let (dave, mut org) = org_with_dave(&mut rng, IdentityPinProvenance::Observed);
    assert_eq!(org.rotate_all(&mut rng), [""; 0]);

    let newer = STATES_PER_PAGE + 8;
    org.renew_members_key(&mut ManyRng(0), &[&dave], newer);
    org.renew_founders_key(&mut rng);
    org.http.requests.clear();
    assert_eq!(org.rotate_all(&mut rng), [ADMIN_GRP, MEMBER_GRP]);

    assert_eq!(org.http.wrapped_epoch(MEMBER_GRP, ALICE), 2);
    let second_page = format!("afterVersion={STATES_PER_PAGE}");
    for (kind, id) in [("organization", ORG_ID), ("group", MEMBER_GRP)] {
        let path = format!("/principals/{kind}/{id}/policy?");
        let reads_it =
            |request: &String| request.contains(&path) && request.ends_with(&second_page);
        assert!(org.http.requests.iter().any(reads_it), "{kind}");
    }
}

/// Alice's device signed the newest states. Its key is only in her device chain.
#[test]
fn a_signer_whose_devices_cannot_be_read_now_is_not_refused() {
    let mut rng = TestRng(120);
    let (dave, mut org) = org_with_dave(&mut rng, IdentityPinProvenance::Link);
    org.renew_members_key(&mut ManyRng(0), &[&dave], 1);
    let devices = format!("/auth/device-states/{ALICE}");
    org.http.fail(&devices, Failure::Status(503), 1);

    let err = org.rotate(&mut rng).unwrap_err();
    assert!(
        matches!(err, SyncError::HttpStatus(ref http) if http.status == 503),
        "{err}"
    );
    assert_eq!(org.rotate_all(&mut rng), [""; 0]);
}

/// Bob opens Alice's link while his install looks at a large organization. She
/// vouches for everyone then, also for those who were refused before.
#[test]
fn a_look_takes_in_whom_the_user_verifies_meanwhile() {
    let mut rng = TestRng(116);
    let mut many = ManyRng(0);
    let users: Vec<_> = (0..30)
        .map(|n| {
            let user_id = format!("eeeeeeee-eeee-4eee-8eee-{n:012}");
            RosterUser::create_with_device(&mut many, Box::leak(user_id.into_boxed_str())).0
        })
        .collect();
    let members: Vec<_> = users
        .iter()
        .map(|user| Member { user, pin: None })
        .collect();
    let by_sight = FounderPin::Hers(IdentityPinProvenance::Observed);
    let mut org = SharedOrg::create_trusting(&mut rng, &members, &by_sight);
    org.renew_founders_key(&mut rng);
    let first = org.rotate(&mut rng).unwrap();
    assert!(matches!(first.state, KeyLookState::Unfinished));

    let verified = org.alice.pin(IdentityPinProvenance::Link);
    let _ = upsert_trusted_user_identity_pin(&mut org.bob_device.db, &verified).unwrap();
    assert_eq!(org.rotate_all(&mut rng), [ADMIN_GRP, MEMBER_GRP]);
}

/// Bob's install knows Alice only by sight, so she vouches for nobody.
#[test]
fn a_member_nobody_vouches_for_gets_no_key() {
    // A member without a pin is refused before anybody looks at the others.
    for (daves_pin, refused) in [(None, &[DAVE][..]), (ON_SIGHT, &[ALICE, DAVE])] {
        let mut rng = TestRng(112);
        let mut org = org(&mut rng, IdentityPinProvenance::Observed, daves_pin);

        let (rotated, refusals) = org.rotate_what_is_possible(&mut rng);
        assert_eq!(rotated, [""; 0]);
        let told: Vec<_> = refusals
            .iter()
            .filter_map(|refusal| refusal.user_id.as_deref())
            .collect();
        assert_eq!(told, refused);
        for refusal in &refusals {
            // Nothing is wrong with `Admins`: Alice's key is the one it is wrapped for.
            assert_eq!(refusal.group_id(), Some(MEMBER_GRP));
            let message = refusal.error.to_string();
            assert!(message.contains("vouches for"), "{message}");
        }
        assert_eq!(org.http.rotated, [""; 0]);
        let pin =
            get_effective_user_identity_pin(&mut org.bob_device.db, ORIGIN, Some(ORG_ID), DAVE)
                .unwrap();
        assert_eq!(pin.map(|pin| pin.provenance), daves_pin);
        let incidents = list_security_incidents(&mut org.bob_device.db, 20).unwrap();
        assert!(incidents.is_empty(), "{incidents:?}");
    }
}

/// The server shows somebody else's keys as Dave's.
#[test]
fn keys_that_the_signed_list_does_not_name_are_an_incident_of_the_rotation() {
    let mut rng = TestRng(113);
    let mut org = org(&mut rng, IdentityPinProvenance::Link, None);
    org.http.show_user(&RosterUser::create(&mut rng, DAVE));

    let message = refusal(&mut org, &mut rng);
    assert!(
        message.contains("differs from pinned identity"),
        "{message}"
    );
    assert_eq!(org.http.rotated, [""; 0]);
    let incidents = list_security_incidents(&mut org.bob_device.db, 20).unwrap();
    assert_eq!(incidents.len(), 1);
    assert_eq!(incidents[0].operation, ROTATION_OPERATION);
    assert_eq!(incidents[0].object_id.as_deref(), Some(DAVE));
}

/// The server shows older lists as soon as the rotation asks who vouches.
#[test]
fn an_old_list_vouches_for_nobody() {
    let mut rng = TestRng(114);
    let mut org = org(&mut rng, IdentityPinProvenance::Link, None);
    org.http.shows_old_lists = true;

    let _ = refusal(&mut org, &mut rng);
    assert_eq!(org.http.rotated, [""; 0]);
}

#[test]
fn only_the_list_in_use_vouches() {
    let mut rng = TestRng(115);
    let dave = RosterUser::create(&mut rng, DAVE);
    let vouched_at = |state_hash: &str| RosterRecipientAdmission::RosterVouched {
        pin: dave.pin(IdentityPinProvenance::Observed),
        members_head: PrincipalHeadRef {
            principal_type: "group".to_owned(),
            principal_id: MEMBER_GRP.to_owned(),
            version: 2,
            key_epoch: 1,
            state_hash: state_hash.to_owned(),
            key_fingerprint: String::new(),
        },
    };
    assert!(pin_of_admitted(vouched_at("in use"), "in use").is_ok());
    let old = pin_of_admitted(vouched_at("old"), "in use");
    assert!(matches!(old, Err(SyncError::Protocol(_))), "{old:?}");
}

/// Another member (Carol, not the rotating actor Bob) adds a tablet and signs a
/// folder's deletion proof. Pass 1 reads Carol's older device list first, then
/// learns her newer tablet chain from the deletion proof. Pass 2 refreshes Carol's
/// target and wraps `Members` to her newer `userDeviceStateHash`.
#[test]
fn a_rotation_that_signs_again_reloads_another_members_newer_devices() {
    let mut rng = TestRng(121);
    let mut folders = OrgWithFolders::create(&mut rng);
    folders.carol_adds_a_tablet(&mut rng);
    let carol_new_hash = folders.add_folder_deleted_by_carol(&mut rng, FOLDER);
    let mut org = folders.org;
    org.renew_founders_key(&mut rng);

    assert_eq!(org.rotate_all(&mut rng), [ADMIN_GRP, MEMBER_GRP]);
    let latest_members = org.http.policies[MEMBER_GRP].last().unwrap();
    assert_eq!(latest_members.2, serde_json::json!([]));
    let carol_env = latest_members
        .4
        .as_array()
        .unwrap()
        .iter()
        .find(|env| env["userId"] == CAROL)
        .unwrap();
    assert_eq!(
        carol_env["userDeviceStateHash"],
        serde_json::json!(carol_new_hash)
    );
}
