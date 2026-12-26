//! Cross-organization identity isolation across roster vouching and shared-org
//! group rotation (`#4060` line 224).
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use tearleads_client::repos::identity_pins::{
    IdentityPinProvenance, UserDeviceChainCheckpoint, advance_user_device_chain_checkpoint,
    get_trusted_user_identity_pin, upsert_trusted_user_identity_pin,
};
use tearleads_client::repos::org_identity_pins::{
    get_effective_user_identity_pin, get_org_observed_identity_pin,
};

use crate::admin::http::AdminHttpClient;
use crate::admin::roster_vouching::{
    RosterRecipientAdmission, VerifyRosterRecipientInput, verify_roster_vouched_recipient,
};
use crate::admin_leave_request_check_fixtures::World;
use crate::admin_roster_vouching_fixtures::{
    ADMIN_GRP, ALICE, DAVE, EVE, MEMBER_GRP, MockRosterHttp, NOW_ISO, ORG_ID, ORIGIN, RosterUser,
    add_member, authed_session, init_group,
};
use crate::admin_roster_vouching_tests::founded_in_org;
use crate::admin_shared_org_rotation_direct_fixtures::FOLDER;
use crate::admin_shared_org_rotation_fixtures::{CAROL, Failure, FounderPin, Member, SharedOrg};
use crate::sync::SyncError;
use crate::sync::executor::DefaultSyncLaneExecutor;
use crate::sync::mutations::{CallerUnwrapKeys, ContainerMutationAuthor};
use crate::test_support::{FixedClock, TempTestDir, TestRng, open_chacha_db};

const EVIL_ORG: &str = "99999999-9999-4999-8999-999999999999";
const EVIL_ADMINS: &str = "99999999-aaaa-4999-8999-999999999999";
const EVIL_MEMBERS: &str = "99999999-bbbb-4999-8999-999999999999";

fn build_org_http(
    rng: &mut TestRng,
    org_id: &str,
    admin_grp: &str,
    member_grp: &str,
    founder: &RosterUser,
    dave: &RosterUser,
) -> (MockRosterHttp, String) {
    let admins = init_group(rng, &founder.root_signer(), admin_grp, founder);
    let m1 = init_group(rng, &founder.root_signer(), member_grp, founder);
    let m2 = add_member(
        rng,
        &founder.root_signer(),
        &m1,
        &[(founder, "admin")],
        (dave, "member"),
        &founder.enc_sk,
    );
    let org = founded_in_org(rng, org_id, admin_grp, member_grp, founder, [&admins, &m2]);
    let mut http = MockRosterHttp::new();
    http.register_user(founder);
    http.register_user(dave);
    http.register_policy("organization", org_id, &[&org]);
    http.register_policy("group", admin_grp, &[&admins]);
    http.register_policy("group", member_grp, &[&m1, &m2]);
    (http, m2.head.state_hash)
}

fn verify_in_org(
    db: &mut tearleads_sqlite::NativeSqliteConnection,
    http: &mut MockRosterHttp,
    org_id: &str,
    member_grp: &str,
    members_hash: &str,
) -> Result<RosterRecipientAdmission, SyncError> {
    let clock = FixedClock(1_775_100_000_000);
    let mut client = AdminHttpClient::new(ORIGIN, http, &clock)?;
    client.set_session(authed_session(ALICE, "tok", clock.0))?;
    verify_roster_vouched_recipient(
        db,
        &mut client,
        &VerifyRosterRecipientInput {
            operation: "test.cross_org_vouch",
            organization_id: org_id,
            user_id: DAVE,
            members_group_id: Some(member_grp),
            members_state_hash: Some(members_hash),
            signers: &[],
            now_iso: NOW_ISO,
        },
    )
}

/// Rogue admin Eve in `EVIL_ORG` pins Fake Dave via roster vouching. Honest admin Alice
/// in `ORG_ID` still vouches for Real Dave cleanly, and checking Real Dave's identity link
/// purges `EVIL_ORG`'s false pin and blocks Fake Dave there.
#[test]
fn rogue_admin_pinning_false_dave_in_evil_org_does_not_block_good_org_vouching() {
    let mut rng = TestRng(201);
    let alice = RosterUser::create(&mut rng, ALICE);
    let eve = RosterUser::create(&mut rng, EVE);
    let real_dave = RosterUser::create(&mut rng, DAVE);
    let fake_dave = RosterUser::create(&mut rng, DAVE);

    let (mut evil_http, evil_hash) = build_org_http(
        &mut rng,
        EVIL_ORG,
        EVIL_ADMINS,
        EVIL_MEMBERS,
        &eve,
        &fake_dave,
    );
    let (mut good_http, good_hash) =
        build_org_http(&mut rng, ORG_ID, ADMIN_GRP, MEMBER_GRP, &alice, &real_dave);

    let dir = TempTestDir::new("cross-org-vouching");
    let mut db = open_chacha_db(&dir, "engine.db", 0x31);
    upsert_trusted_user_identity_pin(&mut db, &alice.pin(IdentityPinProvenance::Link)).unwrap();
    upsert_trusted_user_identity_pin(&mut db, &eve.pin(IdentityPinProvenance::Link)).unwrap();

    // 1. Rogue admin Eve in EVIL_ORG pins Fake Dave.
    let evil_res =
        verify_in_org(&mut db, &mut evil_http, EVIL_ORG, EVIL_MEMBERS, &evil_hash).unwrap();
    assert!(matches!(
        evil_res,
        RosterRecipientAdmission::RosterVouched { .. }
    ));
    let fake_fp = fake_dave
        .pin(IdentityPinProvenance::Observed)
        .signing_key_fingerprint;
    let real_fp = real_dave
        .pin(IdentityPinProvenance::Observed)
        .signing_key_fingerprint;
    assert_eq!(
        get_org_observed_identity_pin(&mut db, ORIGIN, EVIL_ORG, DAVE)
            .unwrap()
            .map(|p| p.signing_key_fingerprint),
        Some(fake_fp.clone())
    );
    assert!(
        get_trusted_user_identity_pin(&mut db, ORIGIN, DAVE)
            .unwrap()
            .is_none()
    );

    // 2. Honest admin Alice in ORG_ID vouches for Real Dave cleanly (NOT blocked by EVIL_ORG!).
    let good_res = verify_in_org(&mut db, &mut good_http, ORG_ID, MEMBER_GRP, &good_hash).unwrap();
    match good_res {
        RosterRecipientAdmission::RosterVouched { pin, .. } => {
            assert_eq!(pin.signing_key_fingerprint, real_fp);
        }
        other => panic!("expected RosterVouched for real Dave, got {other:?}"),
    }
    assert_eq!(
        get_org_observed_identity_pin(&mut db, ORIGIN, ORG_ID, DAVE)
            .unwrap()
            .map(|p| p.signing_key_fingerprint),
        Some(real_fp.clone())
    );
    assert_eq!(
        get_org_observed_identity_pin(&mut db, ORIGIN, EVIL_ORG, DAVE)
            .unwrap()
            .map(|p| p.signing_key_fingerprint),
        Some(fake_fp)
    );
    assert!(
        get_trusted_user_identity_pin(&mut db, ORIGIN, DAVE)
            .unwrap()
            .is_none()
    );

    // 3. Checking Real Dave's identity link purges both org-observed rows and overrides EVIL_ORG.
    upsert_trusted_user_identity_pin(&mut db, &real_dave.pin(IdentityPinProvenance::Link)).unwrap();
    assert!(
        get_org_observed_identity_pin(&mut db, ORIGIN, EVIL_ORG, DAVE)
            .unwrap()
            .is_none()
    );
    assert!(
        get_org_observed_identity_pin(&mut db, ORIGIN, ORG_ID, DAVE)
            .unwrap()
            .is_none()
    );
    assert_eq!(
        get_effective_user_identity_pin(&mut db, ORIGIN, Some(EVIL_ORG), DAVE)
            .unwrap()
            .map(|p| (p.signing_key_fingerprint, p.provenance)),
        Some((real_fp, IdentityPinProvenance::Link))
    );
}

/// Shared-organization key rotation in `ORG_ID` MUST succeed and wrap keys to Real Dave
/// even after Bob's device previously observed Fake Dave in `EVIL_ORG`.
#[test]
fn shared_org_rotation_in_good_org_succeeds_after_evil_org_pins_fake_dave() {
    let mut rng = TestRng(202);
    let eve = RosterUser::create(&mut rng, EVE);
    let fake_dave = RosterUser::create(&mut rng, DAVE);
    let (mut real_dave, mut dave_phone) = RosterUser::create_with_device(&mut rng, DAVE);

    let member = Member {
        user: &real_dave,
        pin: None,
    };
    let mut org = SharedOrg::create_trusting(
        &mut rng,
        &[member],
        &FounderPin::Hers(IdentityPinProvenance::Link),
    );
    real_dave.renew_key(&mut rng, &mut dave_phone);
    org.http.show_user(&real_dave);

    // Seed Fake Dave in EVIL_ORG on Bob's device BEFORE rotating ORG_ID.
    upsert_trusted_user_identity_pin(
        &mut org.bob_device.db,
        &eve.pin(IdentityPinProvenance::Link),
    )
    .unwrap();
    let (mut evil_http, evil_hash) = build_org_http(
        &mut rng,
        EVIL_ORG,
        EVIL_ADMINS,
        EVIL_MEMBERS,
        &eve,
        &fake_dave,
    );
    let vouched = verify_in_org(
        &mut org.bob_device.db,
        &mut evil_http,
        EVIL_ORG,
        EVIL_MEMBERS,
        &evil_hash,
    )
    .unwrap();
    assert!(matches!(
        vouched,
        RosterRecipientAdmission::RosterVouched { .. }
    ));

    // Rotating ORG_ID MUST succeed and wrap MEMBER_GRP to Real Dave's renewed epoch 2.
    assert_eq!(org.rotate_all(&mut rng), [MEMBER_GRP]);
    assert_eq!(org.http.wrapped_epoch(MEMBER_GRP, DAVE), 2);
    assert_eq!(
        get_org_observed_identity_pin(&mut org.bob_device.db, ORIGIN, ORG_ID, DAVE)
            .unwrap()
            .map(|p| p.signing_key_fingerprint),
        Some(
            real_dave
                .pin(IdentityPinProvenance::Observed)
                .signing_key_fingerprint
        )
    );
    assert_eq!(
        get_org_observed_identity_pin(&mut org.bob_device.db, ORIGIN, EVIL_ORG, DAVE)
            .unwrap()
            .map(|p| p.signing_key_fingerprint),
        Some(
            fake_dave
                .pin(IdentityPinProvenance::Observed)
                .signing_key_fingerprint
        )
    );
}

/// A higher-version device-chain checkpoint for Fake Dave in `EVIL_ORG` must NOT
/// invalidate or hide Real Dave's genuine device-signed leave request in `ORG_ID`,
/// while advancing Real Dave's own chain checkpoint still invalidates it.
#[test]
fn higher_version_false_dave_chain_in_evil_org_never_hides_real_daves_leave_request() {
    let mut world = World::new(203);
    let fake_dave = RosterUser::create(&mut world.rng, DAVE);
    let fake_pin = fake_dave.pin(IdentityPinProvenance::Observed);
    let real_pin = world.dave.pin(IdentityPinProvenance::Observed);
    let advance_chain = |db: &mut tearleads_sqlite::NativeSqliteConnection,
                         pin: &tearleads_client::repos::identity_pins::TrustedUserIdentityPin,
                         version: i64,
                         fill: &str| {
        advance_user_device_chain_checkpoint(
            db,
            &UserDeviceChainCheckpoint {
                identity_trust_domain: ORIGIN.to_owned(),
                user_id: DAVE.to_owned(),
                root_signing_key_fingerprint: pin.signing_key_fingerprint.clone(),
                root_recovery_key_fingerprint: pin.encapsulation_key_fingerprint.clone(),
                version,
                state_hash: fill.repeat(64),
                updated_at: NOW_ISO.to_owned(),
            },
        )
        .unwrap();
    };

    // Seed a higher-version (v5) checkpoint for Fake Dave's root identity (as pinned in EVIL_ORG).
    advance_chain(&mut world.db, &fake_pin, 5, "f");

    // Real Dave's device-signed leave request (chain version 1) in ORG_ID is settled once and shown.
    let request = world.device_signed();
    world.list_in_directory(DAVE, &request);
    let report = world.check().unwrap();
    assert_eq!((report.settled, report.refusal.is_none()), (1, true));
    assert_eq!(world.shown(), [DAVE]);
    // Second check stays settled (not re-queued forever by Fake Dave's v5 checkpoint).
    assert_eq!(world.check().unwrap().settled, 0);
    assert_eq!(world.shown(), [DAVE]);

    // Advancing Real Dave's own chain checkpoint (v2) DOES invalidate the check as expected.
    advance_chain(&mut world.db, &real_pin, 2, "e");
    assert_eq!(world.shown().len(), 0);
}

/// Verifying Real Dave's identity link during an unfinished key look must drop
/// Fake Dave's cached chain from `UnfinishedKeyLook` and never wrap a group OR
/// direct-shared folder key to Fake Dave on resume (even within the 10-minute
/// chain freshness window), and `clear_superseded_observed_user` must eagerly
/// evict both `unfinished_key_look` and cached projections on the live executor.
#[test]
fn verified_link_during_unfinished_key_look_never_wraps_group_or_folder_to_false_user() {
    let mut rng = TestRng(204);
    let (mut fake_dave, mut fake_phone) = RosterUser::create_with_device(&mut rng, DAVE);
    let real_dave = RosterUser::create(&mut rng, DAVE);
    let carol = RosterUser::create(&mut rng, CAROL);

    let mut org = SharedOrg::create_trusting(
        &mut rng,
        &[
            Member {
                user: &fake_dave,
                pin: None,
            },
            Member {
                user: &carol,
                pin: None,
            },
        ],
        &FounderPin::Hers(IdentityPinProvenance::Link),
    );
    org.add_direct_folder(&mut rng, FOLDER, &[&fake_dave, &carol]);
    fake_dave.renew_key(&mut rng, &mut fake_phone);
    org.http.show_user(&fake_dave);

    // Run 1 reads Fake Dave's epoch-2 chain into `org.look` and pins Fake Dave in
    // `organization_observed_identity_pins`, while Carol's 404 refuses both the group
    // and direct folder so `org.look` keeps Fake Dave's chain for 10 minutes.
    org.http.fail(
        &format!("/auth/device-states/{CAROL}"),
        Failure::Status(404),
        1,
    );
    let (rotated1, refusals1) = org.rotate_what_is_possible(&mut rng);
    assert_eq!(rotated1, [""; 0]);
    assert!(!refusals1.is_empty());
    assert_eq!(org.http.renewed_folders, [""; 0]);

    // Live executor eviction check: `clear_superseded_observed_user` drops Fake Dave
    // from `unfinished_key_look` and clears cached container/doc projections.
    let real_pin = real_dave.pin(IdentityPinProvenance::Link);
    let mut exec = DefaultSyncLaneExecutor::new(
        ContainerMutationAuthor {
            organization_id: ORG_ID.to_owned(),
            signer_user_id: org.bob.user_id.to_owned(),
            signer_device_id: org.bob.device_signer_id(),
            signer_public_key: org.bob.device_sig_pk.clone(),
            signer_secret_key: zeroize::Zeroizing::new(org.bob.device_sig_sk.clone()),
        },
        CallerUnwrapKeys::default(),
        "documents",
        1,
    );
    *exec.unfinished_key_look_mut() = org.look.clone();
    exec.prime_verified_container_projection(FOLDER.to_owned(), serde_json::json!({"ok": true}));
    exec.clear_superseded_observed_user(DAVE, &real_pin.signing_key_fingerprint);
    assert!(!exec.unfinished_key_look_mut().evict_user(DAVE, None));
    assert!(exec.cached_verified_container_projection(FOLDER).is_none());

    // Now Bob verifies Real Dave's identity link directly in SQLite (WITHOUT clearing
    // `org.look`) and resumes the unfinished look 1 second later while Carol is healthy.
    upsert_trusted_user_identity_pin(&mut org.bob_device.db, &real_pin).unwrap();
    org.now_ms += 1_000;
    let (rotated2, refusals2) = org.rotate_what_is_possible(&mut rng);
    assert!(
        rotated2.is_empty(),
        "group must not rotate to Fake Dave after Real Dave's link is verified: {rotated2:?}"
    );
    assert!(
        org.http.renewed_folders.is_empty(),
        "direct folder must NEVER wrap a new key to Fake Dave after Real Dave's link is verified"
    );
    assert_eq!(org.http.folder_epoch(FOLDER, DAVE), 1);
    assert!(refusals2.iter().any(|r| r.group_id() == Some(MEMBER_GRP)));
    assert!(refusals2.iter().any(|r| r.folder_id() == Some(FOLDER)));
}
