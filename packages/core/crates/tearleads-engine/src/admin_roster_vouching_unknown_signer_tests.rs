#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

//! Roster-vouching security tests for unknown, external-authority, and retried signers.

use tearleads_client::repos::incidents::list_security_incidents;

use crate::admin::policy_mutations_ops::{
    AddGroupMemberInput, GroupPolicyUpdateContext, build_add_group_member_policy,
};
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

/// Alice vouches for Dave. Nothing in that says who Eve is, who signed the last change.
#[test]
fn vouching_for_a_recipient_stores_no_admin_whom_others_name_differently() {
    let people = People::new(&mut TestRng(70));
    let mut device = Device::of(&people.alice);
    let (mut http, head) = people.served(MEMBER_GRP, &people.invented_eve);
    let checked = run_verify(
        &mut device.storage,
        &mut http,
        DAVE,
        Some(MEMBER_GRP),
        Some(&head),
    );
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
    let checked = run_verify(
        &mut device.storage,
        &mut http,
        DAVE,
        Some(MEMBER_GRP),
        Some(&head),
    )
    .unwrap();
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
    let (mut http, head) = people.served_external_authority(&people.invented_eve);
    let checked = run_verify(
        &mut device.storage,
        &mut http,
        DAVE,
        Some(MEMBER_GRP),
        Some(&head),
    );
    assert!(matches!(checked, Err(SyncError::Keying(_))), "{checked:?}");
    assert_eq!(device.stored_key(EVE), None);
    assert_eq!(device.stored_key(DAVE), None);
}

#[test]
fn vouching_for_a_recipient_stores_real_external_authority_admin() {
    let people = People::new(&mut TestRng(75));
    let mut device = Device::of(&people.alice);
    let (mut http, head) = people.served_external_authority(&people.eve);
    let checked = run_verify(
        &mut device.storage,
        &mut http,
        DAVE,
        Some(MEMBER_GRP),
        Some(&head),
    )
    .unwrap();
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
    let m1 = init_group(rng, &founder, MEMBER_GRP, alice);
    let m2 = add_member(
        rng,
        &founder,
        &m1,
        &[(alice, "admin")],
        (dave, "member"),
        &alice.enc_sk,
    );
    let org = founded_by(rng, alice, [&a1, &m2]);
    // Forged Members history signed by Mallory (self-signed v1), NOT in org directory.
    let forged = init_group(rng, &mallory.root_signer(), MEMBER_GRP, mallory);

    let mut http = MockRosterHttp::new();
    for user in [alice, dave, mallory] {
        http.register_user(user);
    }
    http.register_policy("organization", ORG_ID, &[&org]);
    http.register_policy("group", ADMIN_GRP, &[&a1]);
    http.register_policy("group", MEMBER_GRP, &[&forged]);
    http.register_policy("group", MEMBER_GRP, &[&m1, &m2]);

    let mut device = Device::of(alice);
    let checked = run_verify(
        &mut device.storage,
        &mut http,
        DAVE,
        Some(MEMBER_GRP),
        Some(&forged.head.state_hash),
    )
    .unwrap();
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
    // Admins: Alice adds real Eve, then real Eve adds Dave (so Eve is staged during Admins).
    let a1 = init_group(rng, &founder, ADMIN_GRP, alice);
    let a2 = add_member(
        rng,
        &founder,
        &a1,
        &[(alice, "admin")],
        (eve, "admin"),
        &alice.enc_sk,
    );
    let a3 = add_member(
        rng,
        &eve.root_signer(),
        &a2,
        &[(alice, "admin"), (eve, "admin")],
        (dave, "admin"),
        &eve.enc_sk,
    );
    // Members: Alice adds a wrong-fingerprint Eve, then real Eve signs Members v3 via Admins.
    let wrong_fp_eve = RosterUser {
        bundle_fp: "f".repeat(64),
        ..RosterUser::create(&mut TestRng(83), EVE)
    };
    let m1 = init_group(rng, &founder, MEMBER_GRP, alice);
    let m2 = add_member(
        rng,
        &founder,
        &m1,
        &[(alice, "admin")],
        (&wrong_fp_eve, "member"),
        &alice.enc_sk,
    );
    let snap_m2 = snapshot_from_output(
        &m2,
        vec![alice.projection("admin"), wrong_fp_eve.projection("member")],
        vec![],
    );
    let m3 = build_add_group_member_policy(
        rng,
        &eve.root_signer(),
        &AddGroupMemberInput {
            context: GroupPolicyUpdateContext {
                current: &snap_m2,
                external_authority: Some(&a3.head),
                signed_at: NOW_ISO,
                container_mutations: None,
            },
            target_member: &dave.projection("member"),
            target_encryption: &dave.target(),
            current_member_targets: &[alice.target(), wrong_fp_eve.target()],
            signer_encryption_secret_key: Some(&alice.enc_sk),
        },
    )
    .unwrap();
    let org = founded_by(rng, alice, [&a3, &m3]);

    let mut http = MockRosterHttp::new();
    for user in [alice, eve, dave, mallory] {
        http.register_user(user);
    }
    http.register_policy("organization", ORG_ID, &[&org]);
    http.register_policy("group", ADMIN_GRP, &[&a1, &a2, &a3]);
    http.register_policy("group", MEMBER_GRP, &[&m1, &m2, &m3]);

    let mut device = Device::of(alice);
    // Target MALLORY is absent from Members; contradiction MUST still raise Keying + incident!
    let checked = run_verify(
        &mut device.storage,
        &mut http,
        MALLORY,
        Some(MEMBER_GRP),
        Some(&m3.head.state_hash),
    );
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
    let checked = run_verify(
        &mut device.storage,
        &mut http,
        MALLORY,
        Some(MEMBER_GRP),
        Some(&head),
    );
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
