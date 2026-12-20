#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use tearleads_client::repos::checkpoints::advance_principal_policy_checkpoint;
use tearleads_client::repos::identity_pins::{
    IdentityPinProvenance, UserDeviceChainCheckpoint, advance_user_device_chain_checkpoint,
    get_trusted_user_identity_pin, list_user_device_chain_heads, upsert_trusted_user_identity_pin,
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
use crate::sync::SyncError;
use crate::sync::recipient_checkpoints::RecipientCheckpoints;
use crate::sync::verified_read::is_rollback_refusal;
use crate::test_support::{TempTestDir, TestRng, open_chacha_db};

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
    let org = build_initial_organization_policy(
        &mut rng,
        &alice.root_signer(),
        &InitialOrgPolicyInput {
            organization_id: ORG_ID,
            admin_group_id: ADMIN_GRP,
            member_group_id: MEMBER_GRP,
            group_heads: &[admins.head.clone(), m4.head.clone()],
            founder_projection: &alice.projection("admin"),
            founder_target: &alice.target(),
            signed_at: NOW_ISO,
        },
    )
    .unwrap();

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

    let mut http = MockRosterHttp::new();
    http.register_user(&eve);
    http.register_user(&dave);
    http.register_policy("group", MEMBER_GRP, &[&m1, &m2]);
    (eve, [m1, m2], http)
}

#[test]
fn roster_vouching_refuses_unvouched_or_tampered_and_writes_zero_pins() {
    let mut rng = TestRng(43);
    let (eve, [m1, m2], mut http) = eve_adds_dave(&mut rng);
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
    let mut http2 = MockRosterHttp::new();
    http2.register_user(&eve);
    http2.register_user(&impostor);
    http2.register_policy("group", MEMBER_GRP, &[&m1, &m2]);
    let _ =
        upsert_trusted_user_identity_pin(&mut db, &eve.pin(IdentityPinProvenance::Link)).unwrap();
    let err = run_verify(
        &mut db,
        &mut http2,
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
    assert_eq!(incidents[0].operation, "test.roster_vouch");
}

/// A Members group to which Eve added Dave and Carol, and a server that shows it.
fn eve_added_two(
    rng: &mut TestRng,
    dave: &RosterUser,
    carol: &RosterUser,
) -> (RosterUser, MockRosterHttp) {
    let eve = RosterUser::create(rng, EVE);
    let signer = eve.root_signer();
    let m1 = init_group(rng, &signer, MEMBER_GRP, &eve);
    let first = [(&eve, "admin")];
    let m2 = add_member(rng, &signer, &m1, &first, (dave, "member"), &eve.enc_sk);
    let both = [(&eve, "admin"), (dave, "member")];
    let m3 = add_member(rng, &signer, &m2, &both, (carol, "member"), &eve.enc_sk);
    let mut http = MockRosterHttp::new();
    for user in [&eve, dave, carol] {
        http.register_user(user);
    }
    http.register_policy("group", MEMBER_GRP, &[&m1, &m2, &m3]);
    (eve, http)
}

fn daves_checkpoint(
    dave: &RosterUser,
    version: i64,
    state_hash: &str,
) -> UserDeviceChainCheckpoint {
    let pin = dave.pin(IdentityPinProvenance::Observed);
    UserDeviceChainCheckpoint {
        identity_trust_domain: ORIGIN.to_owned(),
        user_id: DAVE.to_owned(),
        root_signing_key_fingerprint: pin.signing_key_fingerprint,
        root_recovery_key_fingerprint: pin.encapsulation_key_fingerprint,
        version,
        state_hash: state_hash.to_owned(),
        updated_at: NOW_ISO.to_owned(),
    }
}

/// The server shows another device list of Dave than it did before. Nothing of it
/// is kept, and a folder can still be shared with Carol.
#[test]
fn roster_vouching_refuses_a_device_list_that_contradicts_the_local_checkpoint() {
    let mut rng = TestRng(45);
    let dave = RosterUser::create(&mut rng, DAVE);
    let carol = RosterUser::create(&mut rng, CAROL);
    let (eve, mut http) = eve_added_two(&mut rng, &dave, &carol);

    for (version, code) in [(1, "equivocation"), (9, "rollback")] {
        let dir = TempTestDir::new("roster-contradiction");
        let mut db = open_chacha_db(&dir, "roster.db", 0x11);
        upsert_trusted_user_identity_pin(&mut db, &eve.pin(IdentityPinProvenance::Link)).unwrap();
        let seen_before = daves_checkpoint(&dave, version, &"7".repeat(64));
        advance_user_device_chain_checkpoint(&mut db, &seen_before).unwrap();
        let heads = list_user_device_chain_heads(&mut db).unwrap();

        let err = run_verify(&mut db, &mut http, DAVE, Some(MEMBER_GRP), None).unwrap_err();
        assert!(matches!(err, SyncError::Keying(_)), "{code}: {err}");
        let incidents = list_security_incidents(&mut db, 20).unwrap();
        assert_eq!(incidents.len(), 1, "{incidents:?}");
        assert_eq!(incidents[0].code, code);
        assert_eq!(incidents[0].object_id.as_deref(), Some(DAVE));
        let pin = get_trusted_user_identity_pin(&mut db, ORIGIN, DAVE).unwrap();
        assert!(pin.is_none());
        assert_eq!(list_user_device_chain_heads(&mut db).unwrap(), heads);

        let carols = run_verify(&mut db, &mut http, CAROL, Some(MEMBER_GRP), None).unwrap();
        assert!(matches!(
            carols,
            RosterRecipientAdmission::RosterVouched { .. }
        ));
    }
}

/// An answer may cross a newer one on its way. The second answer is right.
#[test]
fn roster_vouching_asks_again_for_a_device_list_that_is_only_older() {
    let mut rng = TestRng(46);
    let (mut dave, mut phone) = RosterUser::create_with_device(&mut rng, DAVE);
    let carol = RosterUser::create(&mut rng, CAROL);
    let (eve, mut http) = eve_added_two(&mut rng, &dave, &carol);
    let older = http.device_states[DAVE].clone();
    dave.renew_key(&mut rng, &mut phone);
    http.register_user(&dave);
    let _ = http.shown_first.insert(DAVE.to_owned(), older);

    let dir = TempTestDir::new("roster-older-once");
    let mut db = open_chacha_db(&dir, "roster.db", 0x11);
    upsert_trusted_user_identity_pin(&mut db, &eve.pin(IdentityPinProvenance::Link)).unwrap();
    let head = &dave.device_head;
    let seen_before = daves_checkpoint(
        &dave,
        head["version"].as_i64().unwrap(),
        head["stateHash"].as_str().unwrap(),
    );
    advance_user_device_chain_checkpoint(&mut db, &seen_before).unwrap();

    let daves = run_verify(&mut db, &mut http, DAVE, Some(MEMBER_GRP), None).unwrap();
    assert!(matches!(
        daves,
        RosterRecipientAdmission::RosterVouched { .. }
    ));
    assert_eq!(list_security_incidents(&mut db, 20).unwrap().len(), 0);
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
