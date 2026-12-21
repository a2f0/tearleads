#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

//! Roster-vouching security tests for unknown, external-authority, and retried signers.

use tearleads_client::repos::incidents::list_security_incidents;

use crate::admin::policy_mutations_ops::{GroupPolicyUpdateContext, build_rotate_group_key_policy};
use crate::admin::policy_types::{PrincipalHeadRef, PrincipalSigner, SignedPrincipalPolicyOutput};
use crate::admin::roster_vouching::RosterRecipientAdmission;
use crate::admin_policy_tests::snapshot_from_output;
use crate::admin_roster_vouching_fixtures::{
    ADMIN_GRP, DAVE, EVE, MEMBER_GRP, MockRosterHttp, NOW_ISO, ORG_ID, RosterUser, add_member,
    init_group, run_verify,
};
use crate::admin_roster_vouching_tests::founded_by;
use crate::admin_unknown_signer_tests::{Device, MALLORY, People, key_of};
use crate::sync::SyncError;
use crate::test_support::TestRng;

pub(crate) type MemberStep<'a> = (
    &'a PrincipalSigner<'a>,
    &'a [(&'a RosterUser, &'a str)],
    (&'a RosterUser, &'a str),
    &'a [u8],
);

pub(crate) fn build_group_chain(
    rng: &mut TestRng,
    group_id: &str,
    founder_user: &RosterUser,
    steps: &[MemberStep<'_>],
) -> Vec<SignedPrincipalPolicyOutput> {
    let mut states = vec![init_group(
        rng,
        &founder_user.root_signer(),
        group_id,
        founder_user,
    )];
    for &(who, cur, added, enc_sk) in steps {
        let next = add_member(rng, who, states.last().unwrap(), cur, added, enc_sk);
        states.push(next);
    }
    states
}

pub(crate) fn mock_org_http(
    users: &[&RosterUser],
    org: Option<&SignedPrincipalPolicyOutput>,
    groups: &[(&str, &[&SignedPrincipalPolicyOutput])],
) -> MockRosterHttp {
    let mut http = MockRosterHttp::new();
    for user in users {
        http.register_user(user);
    }
    if let Some(org) = org {
        http.register_policy("organization", ORG_ID, &[org]);
    }
    for (group_id, states) in groups {
        http.register_policy("group", group_id, states);
    }
    http
}

fn verify_member(
    device: &mut Device,
    http: &mut MockRosterHttp,
    user_id: &str,
    head: &str,
) -> Result<RosterRecipientAdmission, SyncError> {
    run_verify(
        &mut device.storage,
        http,
        user_id,
        Some(MEMBER_GRP),
        Some(head),
    )
}

pub(crate) fn rotate_group(
    rng: &mut TestRng,
    signer: &PrincipalSigner<'_>,
    prev: &SignedPrincipalPolicyOutput,
    cur: &[(&RosterUser, &str)],
    external_authority: Option<&PrincipalHeadRef>,
) -> SignedPrincipalPolicyOutput {
    let proj = cur.iter().map(|(u, r)| u.projection(r)).collect();
    let targets: Vec<_> = cur.iter().map(|(u, _)| u.target()).collect();
    let snap = snapshot_from_output(prev, proj, vec![]);
    let ctx = GroupPolicyUpdateContext {
        current: &snap,
        external_authority,
        signed_at: NOW_ISO,
        container_mutations: None,
    };
    build_rotate_group_key_policy(rng, signer, &ctx, &targets).unwrap()
}

fn serve_org_groups(
    rng: &mut TestRng,
    founder: &RosterUser,
    users: &[&RosterUser],
    admins: &[SignedPrincipalPolicyOutput],
    members: &[SignedPrincipalPolicyOutput],
) -> (MockRosterHttp, String) {
    let org = founded_by(
        rng,
        founder,
        [admins.last().unwrap(), members.last().unwrap()],
    );
    let admin_refs: Vec<_> = admins.iter().collect();
    let member_refs: Vec<_> = members.iter().collect();
    let http = mock_org_http(
        users,
        Some(&org),
        &[(ADMIN_GRP, &admin_refs), (MEMBER_GRP, &member_refs)],
    );
    (http, members.last().unwrap().head.state_hash.clone())
}

/// Alice adds Eve to `Admins` (NOT `Members`) and adds Dave to `Members`.
/// Then `signer` signs `Members` v3 rotating keys via `externalAuthority = Admins v2`.
fn served_external_authority(people: &People, signer: &RosterUser) -> (MockRosterHttp, String) {
    let People {
        alice,
        eve,
        dave,
        mallory,
        ..
    } = people;
    let rng = &mut TestRng(73);
    let founder = alice.root_signer();
    let admins = build_group_chain(
        rng,
        ADMIN_GRP,
        alice,
        &[(&founder, &[(alice, "admin")], (eve, "admin"), &alice.enc_sk)],
    );
    let mut members = build_group_chain(
        rng,
        MEMBER_GRP,
        alice,
        &[(
            &founder,
            &[(alice, "admin")],
            (dave, "member"),
            &alice.enc_sk,
        )],
    );
    let m3 = rotate_group(
        rng,
        &signer.root_signer(),
        members.last().unwrap(),
        &[(alice, "admin"), (dave, "member")],
        Some(&admins.last().unwrap().head),
    );
    members.push(m3);
    serve_org_groups(
        rng,
        alice,
        &[alice, signer, dave, mallory],
        &admins,
        &members,
    )
}

/// Alice vouches for Dave. Nothing in that says who Eve is, who signed the last change.
#[test]
fn vouching_for_a_recipient_stores_no_admin_whom_others_name_differently() {
    let people = People::new(&mut TestRng(70));
    let mut device = Device::of(&people.alice);
    let (mut http, head) = people.served(MEMBER_GRP, &people.invented_eve);
    let checked = verify_member(&mut device, &mut http, DAVE, &head);
    assert!(matches!(checked, Err(SyncError::Keying(_))), "{checked:?}");
    assert_eq!(
        device.stored_key(EVE),
        None,
        "invented key {}, {checked:?}",
        key_of(&people.invented_eve)
    );
}

#[test]
fn vouching_for_a_recipient_stores_the_admins_who_signed() {
    let people = People::new(&mut TestRng(70));
    let mut device = Device::of(&people.alice);
    let (mut http, head) = people.served(MEMBER_GRP, &people.eve);
    let checked = verify_member(&mut device, &mut http, DAVE, &head).unwrap();
    assert!(matches!(
        checked,
        RosterRecipientAdmission::RosterVouched { .. }
    ));
    assert_eq!(device.stored_key(EVE), Some(key_of(&people.eve)));
}

/// An external-authority admin (in `Admins`, not in `Members`) whose keys differ from
/// what `Admins` commits MUST NOT be accepted or pinned when vouching for Dave!
#[test]
fn vouching_for_a_recipient_stores_no_external_authority_admin_whom_admins_names_differently() {
    let people = People::new(&mut TestRng(75));
    let mut device = Device::of(&people.alice);
    let (mut http, head) = served_external_authority(&people, &people.invented_eve);
    let checked = verify_member(&mut device, &mut http, DAVE, &head);
    assert!(matches!(checked, Err(SyncError::Keying(_))), "{checked:?}");
    assert_eq!(device.stored_key(EVE), None);
    assert_eq!(device.stored_key(DAVE), None);
}

#[test]
fn vouching_for_a_recipient_stores_real_external_authority_admin() {
    let people = People::new(&mut TestRng(75));
    let mut device = Device::of(&people.alice);
    let (mut http, head) = served_external_authority(&people, &people.eve);
    let checked = verify_member(&mut device, &mut http, DAVE, &head).unwrap();
    assert!(matches!(
        checked,
        RosterRecipientAdmission::RosterVouched { .. }
    ));
    assert_eq!(device.stored_key(EVE), Some(key_of(&people.eve)));
    assert_eq!(device.stored_key(DAVE), Some(key_of(&people.dave)));
}

/// If a failed initial `read_members` attempt stages an unpinned signer from a forged
/// `explicit_members_state_hash`, retrying via `read_members_again` MUST forget that
/// signer and NEVER commit their pin!
#[test]
fn vouching_for_a_recipient_forgets_signers_staged_during_failed_first_read() {
    let people = People::new(&mut TestRng(76));
    let People {
        alice,
        dave,
        mallory,
        ..
    } = &people;
    let rng = &mut TestRng(77);
    let founder = alice.root_signer();
    let a1 = init_group(rng, &founder, ADMIN_GRP, alice);
    let members = build_group_chain(
        rng,
        MEMBER_GRP,
        alice,
        &[(
            &founder,
            &[(alice, "admin")],
            (dave, "member"),
            &alice.enc_sk,
        )],
    );
    let org = founded_by(rng, alice, [&a1, members.last().unwrap()]);
    let forged = init_group(rng, &mallory.root_signer(), MEMBER_GRP, mallory);
    let member_refs: Vec<_> = members.iter().collect();
    let mut http = mock_org_http(
        &[alice, dave, mallory],
        Some(&org),
        &[
            (ADMIN_GRP, &[&a1]),
            (MEMBER_GRP, &[&forged]),
            (MEMBER_GRP, &member_refs),
        ],
    );

    let mut device = Device::of(alice);
    let checked = verify_member(&mut device, &mut http, DAVE, &forged.head.state_hash).unwrap();
    assert!(matches!(
        checked,
        RosterRecipientAdmission::RosterVouched { .. }
    ));
    assert_eq!(device.stored_key(DAVE), Some(key_of(dave)));
    assert_eq!(
        device.stored_key(MALLORY),
        None,
        "forged signer from failed first attempt must not be pinned"
    );
}

/// If an unpinned signer was already staged during `Admins` and later signs `Members`
/// with a contradictory `Members` projection entry for themselves, `read_members`
/// MUST still refuse with `Keying` and record a security incident even when the
/// requested target user is absent from `Members`.
#[test]
fn vouching_refuses_contradictory_members_projection_for_staged_admins_signer() {
    let people = People::new(&mut TestRng(81));
    let People {
        alice,
        eve,
        dave,
        mallory,
        ..
    } = &people;
    let rng = &mut TestRng(82);
    let founder = alice.root_signer();
    let eve_root = eve.root_signer();
    let admins = build_group_chain(
        rng,
        ADMIN_GRP,
        alice,
        &[
            (&founder, &[(alice, "admin")], (eve, "admin"), &alice.enc_sk),
            (
                &eve_root,
                &[(alice, "admin"), (eve, "admin")],
                (dave, "admin"),
                &eve.enc_sk,
            ),
        ],
    );
    let wrong_fp_eve = RosterUser {
        bundle_fp: "f".repeat(64),
        ..RosterUser::create(&mut TestRng(83), EVE)
    };
    let mut members = build_group_chain(
        rng,
        MEMBER_GRP,
        alice,
        &[(
            &founder,
            &[(alice, "admin")],
            (&wrong_fp_eve, "member"),
            &alice.enc_sk,
        )],
    );
    let m3 = rotate_group(
        rng,
        &eve_root,
        members.last().unwrap(),
        &[(alice, "admin"), (&wrong_fp_eve, "member")],
        Some(&admins.last().unwrap().head),
    );
    members.push(m3);
    let (mut http, m3_hash) =
        serve_org_groups(rng, alice, &[alice, eve, dave, mallory], &admins, &members);

    let mut device = Device::of(alice);
    let checked = verify_member(&mut device, &mut http, MALLORY, &m3_hash);
    assert!(matches!(checked, Err(SyncError::Keying(_))), "{checked:?}");
    assert_eq!(device.stored_key(EVE), None);
    assert_eq!(device.stored_key(MALLORY), None);
    let incidents = list_security_incidents(&mut device.storage, 20).unwrap();
    assert!(!incidents.is_empty(), "{incidents:?}");
}

/// A key is only sealed for a recipient whom the vouching has admitted.
#[test]
fn a_made_up_admin_vouches_for_nobody() {
    let people = People::new(&mut TestRng(70));
    let mut device = Device::of(&people.alice);
    let (mut http, head) = people.served(MEMBER_GRP, &people.invented_eve);
    let checked = verify_member(&mut device, &mut http, MALLORY, &head);
    assert!(
        !matches!(
            checked,
            Ok(RosterRecipientAdmission::Verified { .. }
                | RosterRecipientAdmission::RosterVouched { .. })
        ),
        "{checked:?}"
    );
    assert_eq!(device.stored_key(MALLORY), None);
    assert_eq!(device.stored_key(EVE), None);
}
