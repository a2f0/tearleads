//! External-authority verification and refusal tests for
//! [`super::sync_principal_policy_with_authority_and_resolver`].
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use serde_json::Value;
use tearleads_client::repos::checkpoints::{PrincipalPolicyPin, get_principal_policy_checkpoint};
use tearleads_client::repos::identity_pins::{
    IdentityPinProvenance, upsert_trusted_user_identity_pin,
};
use tearleads_client::repos::org_identity_pins::upsert_org_observed_identity_pin;
use tearleads_core::hash::sha256_bytes;
use tearleads_core::keying::{KeyingRefusal, KeyingRefusalKind, KeyingVerificationCode};

use crate::admin::tests::admin_roster_vouching_fixtures::{
    ADMIN_GRP, ALICE, CAROL, DAVE, EVE, MEMBER_GRP, MockRosterHttp, NOW_ISO, ORG_ID, RosterUser,
    add_member, init_group,
};
use crate::sync::principal_sync::{PrincipalPolicySignerKey, PrincipalPolicySyncOutcome};
use crate::sync::step_recipient_refresh_fixtures::CLOCK;
use crate::sync::tests::sync_container_test_helpers::authed_mock_client;
use crate::sync::trust::organization_admins::{OrganizationAdmins, VerifiedPolicyBundleRef};
use crate::sync::trust::organization_admins_tests::{FOREIGN, founded_by, signed_from_outside};
use crate::sync::trust::principal_sync_fetch::{
    PrincipalPolicyResolveSyncRequest, sync_principal_policy_with_authority_and_resolver,
    sync_principal_policy_with_resolver,
};
use crate::sync::{SyncError, hex_lower};
use crate::test_support::{TempTestDir, TestRng, open_chacha_db};

const SPOOF_GRP: &str = "77777777-7777-4777-8777-777777777777";

fn signer_keys(users: &[&RosterUser]) -> Vec<PrincipalPolicySignerKey> {
    users
        .iter()
        .map(|u| PrincipalPolicySignerKey {
            user_id: u.user_id.to_owned(),
            signing_key_fingerprint: hex_lower(&sha256_bytes(&u.root.signing_public_key)),
            signing_public_key: u.root.signing_public_key.clone(),
        })
        .collect()
}

fn fetch_bundle(
    db: &mut tearleads_sqlite::NativeSqliteConnection,
    server: &mut MockRosterHttp,
    signers: &[PrincipalPolicySignerKey],
    principal_type: &str,
    principal_id: &str,
) -> Value {
    let mut client = authed_mock_client(server, &CLOCK);
    let req = PrincipalPolicyResolveSyncRequest {
        organization_id: ORG_ID,
        principal_type,
        principal_id,
        expected_reference: None,
        force_unconditional: true,
        now_iso: NOW_ISO,
    };
    let PrincipalPolicySyncOutcome::Updated { bundle, .. } =
        sync_principal_policy_with_resolver(db, &mut client, &req, |_, _, _| {
            Ok::<_, SyncError>(signers.to_vec())
        })
        .unwrap()
    else {
        panic!("expected Updated bundle for {principal_type}/{principal_id}");
    };
    bundle
}

fn assert_unauthorized_contains(err: SyncError, expected_substr: &str) {
    match err {
        SyncError::Keying(KeyingRefusal {
            kind: KeyingRefusalKind::Verification(KeyingVerificationCode::Unauthorized),
            message,
            ..
        }) => assert!(
            message.contains(expected_substr),
            "expected unauthorized message containing `{expected_substr}`, got: `{message}`"
        ),
        other => panic!("expected Verification(Unauthorized), got: {other:?}"),
    }
}

struct AuthorityFixture {
    alice: RosterUser,
    carol: RosterUser,
    dave: RosterUser,
    eve: RosterUser,
    admins_v1: crate::admin::policy_types::SignedPrincipalPolicyOutput,
    admins_v2: crate::admin::policy_types::SignedPrincipalPolicyOutput,
    members_v1: crate::admin::policy_types::SignedPrincipalPolicyOutput,
}

impl AuthorityFixture {
    fn new(seed: u8) -> Self {
        let mut rng = TestRng(seed);
        let alice = RosterUser::create(&mut rng, ALICE);
        let carol = RosterUser::create(&mut rng, CAROL);
        let dave = RosterUser::create(&mut rng, DAVE);
        let eve = RosterUser::create(&mut rng, EVE);
        let signer = alice.root_signer();
        let admins_v1 = init_group(&mut rng, &signer, ADMIN_GRP, &alice);
        let admins_v2 = add_member(
            &mut rng,
            &signer,
            &admins_v1,
            &[(&alice, "admin")],
            (&carol, "admin"),
            &alice.enc_sk,
        );
        let members_v1 = init_group(&mut rng, &signer, MEMBER_GRP, &alice);
        Self {
            alice,
            carol,
            dave,
            eve,
            admins_v1,
            admins_v2,
            members_v1,
        }
    }

    fn verify_org_admins(
        &self,
        db: &mut tearleads_sqlite::NativeSqliteConnection,
        server: &mut MockRosterHttp,
        record_admins_v2_in_directory: bool,
        pin_co_admin: bool,
    ) -> OrganizationAdmins {
        let _ =
            upsert_trusted_user_identity_pin(db, &self.alice.pin(IdentityPinProvenance::SelfPin))
                .unwrap();
        if pin_co_admin {
            for user in [&self.carol, &self.eve] {
                let _ =
                    upsert_trusted_user_identity_pin(db, &user.pin(IdentityPinProvenance::SelfPin))
                        .unwrap();
            }
        }
        let admins_dir_head = if record_admins_v2_in_directory {
            &self.admins_v2.head
        } else {
            &self.admins_v1.head
        };
        let directory = founded_by(
            &self.alice,
            ORG_ID,
            [admins_dir_head, &self.members_v1.head],
        );
        server.register_policy("organization", ORG_ID, &[&directory]);
        server.register_policy("group", ADMIN_GRP, &[&self.admins_v1, &self.admins_v2]);
        let signers = signer_keys(&[&self.alice, &self.carol, &self.eve]);
        let org_bundle = fetch_bundle(db, server, &signers, "organization", ORG_ID);
        let admins_bundle = fetch_bundle(db, server, &signers, "group", ADMIN_GRP);
        OrganizationAdmins::from_verified_bundles(
            ORG_ID,
            VerifiedPolicyBundleRef::from_verified_json(&org_bundle),
            VerifiedPolicyBundleRef::from_verified_json(&admins_bundle),
        )
        .unwrap()
    }
}

struct AuthorityTestEnv {
    f: AuthorityFixture,
    _dir: TempTestDir,
    db: tearleads_sqlite::NativeSqliteConnection,
    server: MockRosterHttp,
    org_admins: OrganizationAdmins,
}

impl AuthorityTestEnv {
    fn open(seed: u8, name: &str, db_seed: u8, record_admins_v2: bool) -> Self {
        Self::open_with_pins(seed, name, db_seed, record_admins_v2, true)
    }

    fn open_with_pins(
        seed: u8,
        name: &str,
        db_seed: u8,
        record_admins_v2: bool,
        pin_co_admin: bool,
    ) -> Self {
        let f = AuthorityFixture::new(seed);
        let dir = TempTestDir::new(name);
        let mut db = open_chacha_db(&dir, "engine.db", db_seed);
        let mut server = MockRosterHttp::new();
        let org_admins = f.verify_org_admins(&mut db, &mut server, record_admins_v2, pin_co_admin);
        Self {
            f,
            _dir: dir,
            db,
            server,
            org_admins,
        }
    }

    fn sync_group(
        &mut self,
        group_id: &str,
        signers: &[PrincipalPolicySignerKey],
    ) -> Result<PrincipalPolicySyncOutcome, SyncError> {
        let mut client = authed_mock_client(&mut self.server, &CLOCK);
        let req = PrincipalPolicyResolveSyncRequest {
            organization_id: ORG_ID,
            principal_type: "group",
            principal_id: group_id,
            expected_reference: None,
            force_unconditional: true,
            now_iso: NOW_ISO,
        };
        sync_principal_policy_with_authority_and_resolver(
            &mut self.db,
            &mut client,
            &req,
            Some(&self.org_admins),
            |_, _, _| Ok::<_, SyncError>(signers.to_vec()),
        )
    }
    fn register_carol_members_update(&mut self) {
        let members_v2 = signed_from_outside(
            &self.f.members_v1,
            &self.f.alice,
            &self.f.carol,
            &self.f.admins_v2.head,
            &self.f.dave,
        );
        self.server
            .register_policy("group", MEMBER_GRP, &[&self.f.members_v1, &members_v2]);
    }
}

#[test]
fn accepts_group_state_signed_by_co_admin_citing_verified_admins() {
    let mut env = AuthorityTestEnv::open(101, "policy-auth-accept", 0x31, true);
    env.register_carol_members_update();

    let signers = signer_keys(&[&env.f.alice, &env.f.carol]);
    let PrincipalPolicySyncOutcome::Updated { head, .. } =
        env.sync_group(MEMBER_GRP, &signers).unwrap()
    else {
        panic!("expected Updated outcome");
    };
    assert_eq!(head.version, 2);
}

#[test]
fn refuses_group_citing_non_admins_group() {
    let mut env = AuthorityTestEnv::open(102, "policy-auth-foreign", 0x32, true);
    let mut rng = TestRng(103);
    let foreign = init_group(&mut rng, &env.f.eve.root_signer(), FOREIGN, &env.f.eve);
    let forged = signed_from_outside(
        &env.f.members_v1,
        &env.f.alice,
        &env.f.eve,
        &foreign.head,
        &env.f.eve,
    );
    env.server
        .register_policy("group", MEMBER_GRP, &[&env.f.members_v1, &forged]);

    let signers = signer_keys(&[&env.f.alice, &env.f.eve]);
    let err = env.sync_group(MEMBER_GRP, &signers).unwrap_err();
    assert_unauthorized_contains(err, "but the organization's Admins group is");
}

#[test]
fn refuses_group_citing_newer_admins_version_than_directory_records() {
    // Directory only records Admins v1, even though Admins bundle has v2 (with carol).
    let mut env = AuthorityTestEnv::open(104, "policy-auth-stale-dir", 0x33, false);
    env.register_carol_members_update();

    let signers = signer_keys(&[&env.f.alice, &env.f.carol]);
    let err = env.sync_group(MEMBER_GRP, &signers).unwrap_err();
    assert_unauthorized_contains(
        err,
        "cites version 2 of Admins, but the organization records version 1",
    );
}

#[test]
fn refuses_citing_group_whose_uncited_first_state_is_not_org_founder() {
    let mut env = AuthorityTestEnv::open(105, "policy-auth-wrong-founder", 0x34, true);
    // Eve (not Alice, the org founder) creates SPOOF_GRP v1 without externalAuthority,
    // and Carol (a real Admins co-admin) signs v2 citing verified Admins v2.
    let mut rng = TestRng(106);
    let spoof_v1 = init_group(&mut rng, &env.f.eve.root_signer(), SPOOF_GRP, &env.f.eve);
    let spoof_v2 = signed_from_outside(
        &spoof_v1,
        &env.f.eve,
        &env.f.carol,
        &env.f.admins_v2.head,
        &env.f.dave,
    );
    env.server
        .register_policy("group", SPOOF_GRP, &[&spoof_v1, &spoof_v2]);

    let signers = signer_keys(&[&env.f.alice, &env.f.carol, &env.f.eve]);
    let err = env.sync_group(SPOOF_GRP, &signers).unwrap_err();
    assert_unauthorized_contains(err, "was not founded by the organization's founder");
}

#[test]
fn refuses_co_admin_with_substituted_identity_key() {
    // Fresh store: only Alice (founder) is globally pinned; Carol has no trusted pin yet.
    let mut env =
        AuthorityTestEnv::open_with_pins(107, "policy-auth-substituted-coadmin", 0x35, true, false);

    // Dishonest server serves a substituted root identity for Carol's userId and signs
    // Members v2 citing the real Admins v2 head.
    let mut rng = TestRng(209);
    let impostor_carol = RosterUser::create(&mut rng, CAROL);
    assert_ne!(impostor_carol.bundle_fp, env.f.carol.bundle_fp);
    let _ = upsert_org_observed_identity_pin(
        &mut env.db,
        ORG_ID,
        &impostor_carol.pin(IdentityPinProvenance::Observed),
    )
    .unwrap();
    let forged_v2 = signed_from_outside(
        &env.f.members_v1,
        &env.f.alice,
        &impostor_carol,
        &env.f.admins_v2.head,
        &env.f.dave,
    );
    env.server
        .register_policy("group", MEMBER_GRP, &[&env.f.members_v1, &forged_v2]);

    let signers = signer_keys(&[&env.f.alice, &impostor_carol]);
    let err = env.sync_group(MEMBER_GRP, &signers).unwrap_err();
    match err {
        SyncError::Keying(KeyingRefusal {
            kind: KeyingRefusalKind::Verification(KeyingVerificationCode::HashMismatch),
            message,
            ..
        }) => assert!(
            message.contains("does not match the authorizing policy"),
            "unexpected HashMismatch message: `{message}`"
        ),
        other => panic!("expected Verification(HashMismatch), got: {other:?}"),
    }
    let cp = get_principal_policy_checkpoint(&mut env.db, "group", MEMBER_GRP).unwrap();
    assert!(
        cp.is_none_or(|c| matches!(c.pin, PrincipalPolicyPin::OwnerOnly)),
        "forged policy must not advance the checkpoint"
    );
}
