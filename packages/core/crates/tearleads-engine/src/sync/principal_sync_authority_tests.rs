//! External-authority verification and refusal tests for
//! [`super::sync_principal_policy_with_authority_and_resolver`].
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use serde_json::Value;
use tearleads_core::hash::sha256_bytes;
use tearleads_core::keying::{KeyingRefusal, KeyingRefusalKind, KeyingVerificationCode};

use crate::admin_roster_vouching_fixtures::{
    ADMIN_GRP, ALICE, CAROL, DAVE, EVE, MEMBER_GRP, MockRosterHttp, NOW_ISO, ORG_ID, RosterUser,
    add_member, init_group,
};
use crate::sync::organization_admins::OrganizationAdmins;
use crate::sync::organization_admins_tests::{FOREIGN, founded_by, signed_from_outside};
use crate::sync::principal_sync::{PrincipalPolicySignerKey, PrincipalPolicySyncOutcome};
use crate::sync::principal_sync_fetch::{
    PrincipalPolicyResolveSyncRequest, sync_principal_policy_with_authority_and_resolver,
    sync_principal_policy_with_resolver,
};
use crate::sync::step_recipient_refresh_fixtures::CLOCK;
use crate::sync::{SyncError, hex_lower};
use crate::sync_container_test_helpers::authed_mock_client;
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
    ) -> OrganizationAdmins {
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
        OrganizationAdmins::from_verified_bundles(ORG_ID, &org_bundle, &admins_bundle).unwrap()
    }
}

fn sync_group_with_authority(
    db: &mut tearleads_sqlite::NativeSqliteConnection,
    server: &mut MockRosterHttp,
    group_id: &str,
    org_admins: &OrganizationAdmins,
    signers: &[PrincipalPolicySignerKey],
) -> Result<PrincipalPolicySyncOutcome, SyncError> {
    let mut client = authed_mock_client(server, &CLOCK);
    let req = PrincipalPolicyResolveSyncRequest {
        organization_id: ORG_ID,
        principal_type: "group",
        principal_id: group_id,
        expected_reference: None,
        force_unconditional: true,
        now_iso: NOW_ISO,
    };
    sync_principal_policy_with_authority_and_resolver(
        db,
        &mut client,
        &req,
        Some(org_admins),
        |_, _, _| Ok::<_, SyncError>(signers.to_vec()),
    )
}

#[test]
fn accepts_group_state_signed_by_co_admin_citing_verified_admins() {
    let f = AuthorityFixture::new(101);
    let dir = TempTestDir::new("policy-auth-accept");
    let mut db = open_chacha_db(&dir, "engine.db", 0x31);
    let mut server = MockRosterHttp::new();
    let org_admins = f.verify_org_admins(&mut db, &mut server, true);

    let members_v2 = signed_from_outside(
        &f.members_v1,
        &f.alice,
        &f.carol,
        &f.admins_v2.head,
        &f.dave,
    );
    server.register_policy("group", MEMBER_GRP, &[&f.members_v1, &members_v2]);

    let signers = signer_keys(&[&f.alice, &f.carol]);
    let outcome =
        sync_group_with_authority(&mut db, &mut server, MEMBER_GRP, &org_admins, &signers).unwrap();
    let PrincipalPolicySyncOutcome::Updated { head, .. } = outcome else {
        panic!("expected Updated outcome");
    };
    assert_eq!(head.version, 2);
}

#[test]
fn refuses_group_citing_non_admins_group() {
    let f = AuthorityFixture::new(102);
    let dir = TempTestDir::new("policy-auth-foreign");
    let mut db = open_chacha_db(&dir, "engine.db", 0x32);
    let mut server = MockRosterHttp::new();
    let org_admins = f.verify_org_admins(&mut db, &mut server, true);

    let mut rng = TestRng(103);
    let foreign = init_group(&mut rng, &f.eve.root_signer(), FOREIGN, &f.eve);
    let forged = signed_from_outside(&f.members_v1, &f.alice, &f.eve, &foreign.head, &f.eve);
    server.register_policy("group", MEMBER_GRP, &[&f.members_v1, &forged]);

    let signers = signer_keys(&[&f.alice, &f.eve]);
    let err = sync_group_with_authority(&mut db, &mut server, MEMBER_GRP, &org_admins, &signers)
        .unwrap_err();
    assert_unauthorized_contains(err, "but the organization's Admins group is");
}

#[test]
fn refuses_group_citing_newer_admins_version_than_directory_records() {
    let f = AuthorityFixture::new(104);
    let dir = TempTestDir::new("policy-auth-stale-dir");
    let mut db = open_chacha_db(&dir, "engine.db", 0x33);
    let mut server = MockRosterHttp::new();
    // Directory only records Admins v1, even though Admins bundle has v2 (with carol).
    let org_admins = f.verify_org_admins(&mut db, &mut server, false);

    let members_v2 = signed_from_outside(
        &f.members_v1,
        &f.alice,
        &f.carol,
        &f.admins_v2.head,
        &f.dave,
    );
    server.register_policy("group", MEMBER_GRP, &[&f.members_v1, &members_v2]);

    let signers = signer_keys(&[&f.alice, &f.carol]);
    let err = sync_group_with_authority(&mut db, &mut server, MEMBER_GRP, &org_admins, &signers)
        .unwrap_err();
    assert_unauthorized_contains(
        err,
        "cites version 2 of Admins, but the organization records version 1",
    );
}

#[test]
fn refuses_citing_group_whose_uncited_first_state_is_not_org_founder() {
    let f = AuthorityFixture::new(105);
    let dir = TempTestDir::new("policy-auth-wrong-founder");
    let mut db = open_chacha_db(&dir, "engine.db", 0x34);
    let mut server = MockRosterHttp::new();
    let org_admins = f.verify_org_admins(&mut db, &mut server, true);

    // Eve (not Alice, the org founder) creates SPOOF_GRP v1 without externalAuthority,
    // and Carol (a real Admins co-admin) signs v2 citing verified Admins v2.
    let mut rng = TestRng(106);
    let spoof_v1 = init_group(&mut rng, &f.eve.root_signer(), SPOOF_GRP, &f.eve);
    let spoof_v2 = signed_from_outside(&spoof_v1, &f.eve, &f.carol, &f.admins_v2.head, &f.dave);
    server.register_policy("group", SPOOF_GRP, &[&spoof_v1, &spoof_v2]);

    let signers = signer_keys(&[&f.alice, &f.carol, &f.eve]);
    let err = sync_group_with_authority(&mut db, &mut server, SPOOF_GRP, &org_admins, &signers)
        .unwrap_err();
    assert_unauthorized_contains(err, "was not founded by the organization's founder");
}
