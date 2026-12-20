//! A group that keeps its key must not keep the others from getting a new one.
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use serde_json::json;
use tearleads_client::repos::identity_pins::IdentityPinProvenance;
use tearleads_client::repos::incidents::list_security_incidents;

use crate::admin::shared_org_rotation::ROTATION_OPERATION;
use crate::admin::shared_org_rotation_refusals::encode_key_refusals;
use crate::admin_roster_vouching_fixtures::RosterUser;
use crate::admin_shared_org_rotation_fixtures::{
    ADMIN_GRP, ALICE, CAROL, CommitFate, DAVE, MEMBER_GRP, Member, SharedOrg,
};
use crate::test_support::TestRng;

/// Alice, Bob, Carol and Dave, after Alice's key changed, which makes both
/// groups outdated. Bob rotates.
fn org(rng: &mut TestRng) -> SharedOrg {
    let carol = RosterUser::create(rng, CAROL);
    let dave = RosterUser::create(rng, DAVE);
    let mut org = SharedOrg::create(
        rng,
        &[
            Member {
                user: &carol,
                pin: Some(IdentityPinProvenance::Link),
            },
            Member {
                user: &dave,
                pin: None,
            },
        ],
    );
    org.renew_founders_key(rng);
    org
}

#[test]
fn a_refused_group_does_not_stop_the_next_one() {
    let mut rng = TestRng(121);
    let mut org = org(&mut rng);
    org.http.fates = vec![CommitFate::IsForbidden];

    let (rotated, refusals) = org.rotate_what_is_possible(&mut rng);
    assert_eq!(rotated, [MEMBER_GRP]);
    assert_eq!(org.http.wrapped_epoch(MEMBER_GRP, ALICE), 2);
    assert_eq!(org.http.wrapped_epoch(ADMIN_GRP, ALICE), 1);
    let encoded = encode_key_refusals(&refusals);
    assert_eq!(encoded.len(), 1, "{encoded:?}");
    assert_eq!(encoded[0]["groupId"], ADMIN_GRP);
    assert_eq!(encoded[0]["userId"], json!(null));
    assert!(encoded[0]["reason"].as_str().unwrap().contains("403"));

    // The next look tries it again.
    assert_eq!(org.rotate_all(&mut rng), [ADMIN_GRP]);
    assert_eq!(org.http.wrapped_epoch(ADMIN_GRP, ALICE), 2);
}

/// The server shows somebody else's keys as Dave's, who is only in `Members`.
#[test]
fn a_refused_member_stops_only_their_own_groups() {
    let mut rng = TestRng(122);
    let mut org = org(&mut rng);
    org.http.show_user(&RosterUser::create(&mut rng, DAVE));

    let (rotated, refusals) = org.rotate_what_is_possible(&mut rng);
    assert_eq!(rotated, [ADMIN_GRP]);
    assert_eq!(refusals.len(), 1);
    assert_eq!(refusals[0].group_id, MEMBER_GRP);
    assert_eq!(refusals[0].user_id.as_deref(), Some(DAVE));
}

/// The next look can follow at once, so it must not read everybody again.
#[test]
fn a_look_right_after_a_refusal_reads_only_the_refused_member_again() {
    let mut rng = TestRng(124);
    let mut org = org(&mut rng);
    org.http.show_user(&RosterUser::create(&mut rng, DAVE));
    let _ = org.rotate_what_is_possible(&mut rng);
    let reads_of = |org: &SharedOrg, user_id: &str| {
        let is_about = |sent: &&String| sent.contains(user_id);
        org.http.requests.iter().filter(is_about).count()
    };
    // The rotation of `Admins` changed no list of members.
    let before = [CAROL, DAVE].map(|user_id| reads_of(&org, user_id));
    let (rotated, refusals) = org.rotate_what_is_possible(&mut rng);
    assert_eq!(rotated, [""; 0]);
    assert_eq!(refusals.len(), 1);
    let after = [CAROL, DAVE].map(|user_id| reads_of(&org, user_id));
    assert_eq!(after[0], before[0]);
    assert!(after[1] > before[1]);
}

/// The newest state of `Members` no longer has the hash that the organization
/// names.
#[test]
fn a_group_whose_policy_is_refused_does_not_stop_the_others() {
    let mut rng = TestRng(123);
    let mut org = org(&mut rng);
    let states = org.http.policies.get_mut(MEMBER_GRP).unwrap();
    states.last_mut().unwrap().0["keyFingerprint"] = json!("0".repeat(64));

    let (rotated, refusals) = org.rotate_what_is_possible(&mut rng);
    assert_eq!(rotated, [ADMIN_GRP]);
    assert_eq!(refusals.len(), 1);
    assert_eq!(refusals[0].group_id, MEMBER_GRP);
    let incidents = list_security_incidents(&mut org.bob_device.db, 20).unwrap();
    assert_eq!(incidents.len(), 1, "{incidents:?}");
    assert_eq!(incidents[0].operation, ROTATION_OPERATION);
    assert_eq!(incidents[0].object_id.as_deref(), Some(MEMBER_GRP));
}
