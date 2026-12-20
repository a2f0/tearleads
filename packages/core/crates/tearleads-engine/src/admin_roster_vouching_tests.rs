#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use tearleads_client::repos::checkpoints::advance_principal_policy_checkpoint;
use tearleads_client::repos::identity_pins::{
    IdentityPinProvenance, get_trusted_user_identity_pin, upsert_trusted_user_identity_pin,
};
use tearleads_client::repos::incidents::list_security_incidents;

use crate::admin::policy_mutations_ops::{
    GroupPolicyUpdateContext, InitialOrgPolicyInput, RemoveGroupMemberInput,
    build_initial_organization_policy, build_remove_group_member_policy,
};
use crate::admin::policy_types::{PrincipalSigner, SignedPrincipalPolicyOutput};
use crate::admin::roster_vouching::RosterRecipientAdmission;
use crate::admin_policy_tests::snapshot_from_output;
use crate::admin_roster_vouching_fixtures::{
    ADMIN_GRP, ALICE, CAROL, DAVE, EVE, MEMBER_GRP, MockRosterHttp, NOW_ISO, ORG_ID, ORIGIN,
    RosterUser, add_member, init_group, run_verify,
};
use crate::sync::recipient_checkpoints::RecipientCheckpoints;
use crate::sync::verified_read::is_rollback_refusal;
use crate::test_support::{TempTestDir, TestRng, open_chacha_db};

const OTHER_GRP: &str = "66666666-6666-4666-8666-666666666666";

fn founded_by(
    rng: &mut TestRng,
    founder: &RosterUser,
    [admins, members]: [&SignedPrincipalPolicyOutput; 2],
) -> SignedPrincipalPolicyOutput {
    build_initial_organization_policy(
        rng,
        &founder.root_signer(),
        &InitialOrgPolicyInput {
            organization_id: ORG_ID,
            admin_group_id: ADMIN_GRP,
            member_group_id: MEMBER_GRP,
            group_heads: &[admins.head.clone(), members.head.clone()],
            founder_projection: &founder.projection("admin"),
            founder_target: &founder.target(),
            signed_at: NOW_ISO,
        },
    )
    .unwrap()
}

#[test]
fn roster_vouching_returns_verified_immediately_for_link_pinned_user() {
    let mut rng = TestRng(41);
    let dave = RosterUser::create(&mut rng, DAVE);
    let dir = TempTestDir::new("roster-direct-pin");
    let mut db = open_chacha_db(&dir, "roster.db", 0x11);
    let _ =
        upsert_trusted_user_identity_pin(&mut db, &dave.pin(IdentityPinProvenance::Link)).unwrap();
    let mut http = MockRosterHttp::new();
    let res = run_verify(&mut db, &mut http, DAVE, None, None).unwrap();
    assert!(matches!(res, RosterRecipientAdmission::Verified { .. }));
    assert_eq!(http.requests.len(), 0);
}

#[allow(clippy::too_many_lines)]
#[test]
fn roster_vouching_two_hop_departed_and_device_signed_commits_observed_pins() {
    let mut rng = TestRng(42);
    let alice = RosterUser::create(&mut rng, ALICE);
    let carol = RosterUser::create(&mut rng, CAROL);
    let dave = RosterUser::create(&mut rng, DAVE);

    let m1 = init_group(&mut rng, &alice.root_signer(), MEMBER_GRP, &alice);
    let alice_dev_name = alice.device_signer_id();
    let alice_dev_signer = PrincipalSigner {
        user_id: ALICE,
        device_id: &alice_dev_name,
        signing_public_key: &alice.device_sig_pk,
        signing_secret_key: &alice.device_sig_sk,
        checkpoints: RecipientCheckpoints::none(),
    };
    let m2 = add_member(
        &mut rng,
        &alice_dev_signer,
        &m1,
        &[(&alice, "admin")],
        (&carol, "admin"),
        &alice.enc_sk,
    );
    let m3 = add_member(
        &mut rng,
        &carol.root_signer(),
        &m2,
        &[(&alice, "admin"), (&carol, "admin")],
        (&dave, "member"),
        &carol.enc_sk,
    );
    let s3 = snapshot_from_output(
        &m3,
        vec![
            alice.projection("admin"),
            carol.projection("admin"),
            dave.projection("member"),
        ],
        vec![],
    );
    let mut rng_m4 = TestRng(77);
    let m4 = build_remove_group_member_policy(
        &mut rng_m4,
        &alice.root_signer(),
        &RemoveGroupMemberInput {
            context: GroupPolicyUpdateContext {
                current: &s3,
                external_authority: None,
                signed_at: NOW_ISO,
                container_mutations: None,
            },
            removed_user_id: CAROL,
            remaining_member_targets: &[alice.target(), dave.target()],
        },
    )
    .unwrap();
    let admins = init_group(&mut rng, &alice.root_signer(), ADMIN_GRP, &alice);
    let org = founded_by(&mut rng, &alice, [&admins, &m4]);

    let mut http = MockRosterHttp::new();
    for u in [&alice, &carol, &dave] {
        http.register_user(u);
    }
    http.register_policy("organization", ORG_ID, &[&org]);
    http.register_policy("group", ADMIN_GRP, &[&admins]);
    http.register_policy("group", MEMBER_GRP, &[&m1, &m2, &m3, &m4]);

    let dir = TempTestDir::new("roster-two-hop");
    let mut db = open_chacha_db(&dir, "roster.db", 0x11);
    let _ =
        upsert_trusted_user_identity_pin(&mut db, &alice.pin(IdentityPinProvenance::Link)).unwrap();
    let admission = run_verify(&mut db, &mut http, DAVE, None, None).unwrap();
    match admission {
        RosterRecipientAdmission::RosterVouched { pin, members_head } => {
            assert_eq!(pin.user_id, DAVE);
            assert_eq!(pin.provenance, IdentityPinProvenance::Observed);
            assert_eq!(members_head.state_hash, m4.head.state_hash);
        }
        other => panic!("expected RosterVouched, got {other:?}"),
    }
    assert_eq!(
        get_trusted_user_identity_pin(&mut db, ORIGIN, CAROL)
            .unwrap()
            .unwrap()
            .provenance,
        IdentityPinProvenance::Observed
    );
    assert_eq!(
        get_trusted_user_identity_pin(&mut db, ORIGIN, DAVE)
            .unwrap()
            .unwrap()
            .provenance,
        IdentityPinProvenance::Observed
    );
}

/// A Members group in which Eve added Dave, and a server that shows it.
fn eve_adds_dave(
    rng: &mut TestRng,
) -> (RosterUser, [SignedPrincipalPolicyOutput; 2], MockRosterHttp) {
    let eve = RosterUser::create(rng, EVE);
    let dave = RosterUser::create(rng, DAVE);
    let m1 = init_group(rng, &eve.root_signer(), MEMBER_GRP, &eve);
    let m2 = add_member(
        rng,
        &eve.root_signer(),
        &m1,
        &[(&eve, "admin")],
        (&dave, "member"),
        &eve.enc_sk,
    );

    let admins = init_group(rng, &eve.root_signer(), ADMIN_GRP, &eve);
    let org = founded_by(rng, &eve, [&admins, &m2]);
    let mut http = MockRosterHttp::new();
    http.register_user(&eve);
    http.register_user(&dave);
    http.register_policy("organization", ORG_ID, &[&org]);
    http.register_policy("group", ADMIN_GRP, &[&admins]);
    http.register_policy("group", MEMBER_GRP, &[&m1, &m2]);
    (eve, [m1, m2], http)
}

/// The server lists a group of Eve's as Members. It says so of the Admins group,
/// which is the organization's own, and of one that the organization never had.
#[test]
fn roster_vouching_refuses_a_group_that_is_only_listed_as_members() {
    let mut rng = TestRng(45);
    let (eve, _, mut http) = eve_adds_dave(&mut rng);
    let other = init_group(&mut rng, &eve.root_signer(), OTHER_GRP, &eve);
    http.register_policy("group", OTHER_GRP, &[&other]);
    for listed in [ADMIN_GRP, OTHER_GRP] {
        let dir = TempTestDir::new("roster-listed");
        let mut db = open_chacha_db(&dir, "roster.db", 0x11);
        upsert_trusted_user_identity_pin(&mut db, &eve.pin(IdentityPinProvenance::Link)).unwrap();
        http.requests.clear();
        let err = run_verify(&mut db, &mut http, DAVE, Some(listed), None).unwrap_err();
        assert!(err.to_string().contains("disagrees with"), "{err}");
        // The group itself is not even read.
        let path = format!("/principals/group/{listed}/");
        assert!(!http.requests.iter().any(|it| it.starts_with(&path)));
        let pin = get_trusted_user_identity_pin(&mut db, ORIGIN, DAVE).unwrap();
        assert!(pin.is_none());
    }
}

#[test]
fn roster_vouching_refuses_unvouched_or_tampered_and_writes_zero_pins() {
    let mut rng = TestRng(43);
    let (eve, [_, m2], mut http) = eve_adds_dave(&mut rng);
    let dir = TempTestDir::new("roster-unvouched");
    let mut db = open_chacha_db(&dir, "roster.db", 0x11);

    let res = run_verify(
        &mut db,
        &mut http,
        DAVE,
        Some(MEMBER_GRP),
        Some(&m2.head.state_hash),
    )
    .unwrap();
    assert_eq!(res, RosterRecipientAdmission::Unvouched);
    assert!(
        get_trusted_user_identity_pin(&mut db, ORIGIN, DAVE)
            .unwrap()
            .is_none()
    );
    assert!(
        get_trusted_user_identity_pin(&mut db, ORIGIN, EVE)
            .unwrap()
            .is_none()
    );

    // Server substitutes Dave's identity keys -> Keying refusal + security incident + zero pins!
    let impostor = RosterUser::create(&mut rng, DAVE);
    http.register_user(&impostor);
    let _ =
        upsert_trusted_user_identity_pin(&mut db, &eve.pin(IdentityPinProvenance::Link)).unwrap();
    let err = run_verify(
        &mut db,
        &mut http,
        DAVE,
        Some(MEMBER_GRP),
        Some(&m2.head.state_hash),
    )
    .unwrap_err();
    assert!(matches!(err, crate::sync::SyncError::Keying(_)));
    assert!(
        get_trusted_user_identity_pin(&mut db, ORIGIN, DAVE)
            .unwrap()
            .is_none()
    );
    let incidents = list_security_incidents(&mut db, 20).unwrap();
    assert_ne!(incidents.len(), 0);
    assert_eq!(incidents[0].operation, "container.share.roster_vouch");
}

#[test]
fn roster_vouching_refuses_a_members_list_older_than_the_local_checkpoint() {
    let (eve, _, mut http) = eve_adds_dave(&mut TestRng(44));

    for newer_version_known in [false, true] {
        let dir = TempTestDir::new("roster-rollback");
        let mut db = open_chacha_db(&dir, "roster.db", 0x11);
        upsert_trusted_user_identity_pin(&mut db, &eve.pin(IdentityPinProvenance::Link)).unwrap();
        if newer_version_known {
            // Dave may have left in version 3, which the server does not show.
            advance_principal_policy_checkpoint(
                &mut db,
                "group",
                MEMBER_GRP,
                ORG_ID,
                3,
                &"3".repeat(64),
                NOW_ISO,
            )
            .unwrap();
        }
        let checked = run_verify(&mut db, &mut http, DAVE, Some(MEMBER_GRP), None);
        if newer_version_known {
            let err = checked.unwrap_err();
            assert!(is_rollback_refusal(&err), "{err}");
            assert_eq!(list_security_incidents(&mut db, 20).unwrap().len(), 1);
            let pin = get_trusted_user_identity_pin(&mut db, ORIGIN, DAVE).unwrap();
            assert!(pin.is_none());
        } else {
            let admission = checked.unwrap();
            assert!(matches!(
                admission,
                RosterRecipientAdmission::RosterVouched { .. }
            ));
        }
    }
}
