#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

//! The server says who an admin is whom this device has not met, and signs in their name.

use tearleads_client::repos::checkpoints::{PrincipalPolicyPin, get_principal_policy_checkpoint};
use tearleads_client::repos::identity_pins::{
    IdentityPinProvenance, get_trusted_user_identity_pin, upsert_trusted_user_identity_pin,
};
use tearleads_sqlite::NativeSqliteConnection;

use crate::admin::http::AdminHttpClient;
use crate::admin::policy_history::{
    PrincipalHistoryFetchRequest, fetch_and_verify_principal_policy_history,
};
use crate::admin::policy_mutations_ops::{
    AddGroupMemberInput, GroupPolicyUpdateContext, build_add_group_member_policy,
};
use crate::admin::policy_types::{PrincipalSigner, SignedPrincipalPolicyOutput};
use crate::admin::roster_vouching::RosterRecipientAdmission;
use crate::admin_policy_tests::snapshot_from_output;
use crate::admin_roster_vouching_fixtures::{
    ADMIN_GRP, ALICE, DAVE, EVE, MEMBER_GRP, MockRosterHttp, NOW_ISO, ORG_ID, ORIGIN, RosterUser,
    add_member, init_group, run_verify,
};
use crate::admin_roster_vouching_tests::founded_by;
use crate::sync::SyncError;
use crate::sync::http::SessionContext;
use crate::sync::principal_sync::PrincipalPolicySignerKey;
use crate::test_support::{FixedClock, TempTestDir, TestRng, open_chacha_db};

/// Somebody whom the server made up altogether.
const MALLORY: &str = "99999999-9999-4999-8999-999999999999";

/// Alice founded the organization, made Eve an admin, and added Dave.
struct People {
    alice: RosterUser,
    eve: RosterUser,
    /// Eve's ID with keys of the server. What others have signed about Eve stays as it is.
    invented_eve: RosterUser,
    dave: RosterUser,
    mallory: RosterUser,
}

impl People {
    fn new(rng: &mut TestRng) -> Self {
        let eve = RosterUser::create(rng, EVE);
        Self {
            alice: RosterUser::create(rng, ALICE),
            invented_eve: RosterUser {
                bundle_fp: eve.bundle_fp.clone(),
                ..RosterUser::create(rng, EVE)
            },
            eve,
            dave: RosterUser::create(rng, DAVE),
            mallory: RosterUser::create(rng, MALLORY),
        }
    }

    /// A server that shows a group whose last change, the arrival of Mallory, is signed by
    /// `signer`, and the hash of the group's last state.
    fn served(&self, group_id: &str, signer: &RosterUser) -> (MockRosterHttp, String) {
        self.served_with_signer(group_id, signer, false)
    }

    fn served_with_signer(
        &self,
        group_id: &str,
        signer: &RosterUser,
        use_device_signer: bool,
    ) -> (MockRosterHttp, String) {
        let Self {
            alice, eve, dave, ..
        } = self;
        let rng = &mut TestRng(71);
        let founder = alice.root_signer();
        let first = init_group(rng, &founder, group_id, alice);
        let with_eve = add_member(
            rng,
            &founder,
            &first,
            &[(alice, "admin")],
            (eve, "admin"),
            &alice.enc_sk,
        );
        let with_dave = add_member(
            rng,
            &founder,
            &with_eve,
            &[(alice, "admin"), (eve, "admin")],
            (dave, "member"),
            &alice.enc_sk,
        );
        let dev_id = signer.device_signer_id();
        let last_signer = if use_device_signer {
            PrincipalSigner {
                device_id: &dev_id,
                signing_public_key: &signer.device_sig_pk,
                signing_secret_key: &signer.device_sig_sk,
                ..signer.root_signer()
            }
        } else {
            signer.root_signer()
        };
        let with_mallory = add_member(
            rng,
            &last_signer,
            &with_dave,
            &[(alice, "admin"), (eve, "admin"), (dave, "member")],
            (&self.mallory, "admin"),
            // Only the builder needs this key. Nothing verifies what is in an envelope.
            &eve.enc_sk,
        );
        let other_id = if group_id == MEMBER_GRP {
            ADMIN_GRP
        } else {
            MEMBER_GRP
        };
        let other = init_group(rng, &founder, other_id, alice);
        let (admins_head, members_head) = if group_id == MEMBER_GRP {
            (&other, &with_mallory)
        } else {
            (&with_mallory, &other)
        };
        let org = founded_by(rng, alice, [admins_head, members_head]);

        let mut http = MockRosterHttp::new();
        for user in [alice, signer, dave, &self.mallory] {
            http.register_user(user);
        }
        let states = [&first, &with_eve, &with_dave, &with_mallory];
        http.register_policy("organization", ORG_ID, &[&org]);
        http.register_policy("group", other_id, &[&other]);
        http.register_policy("group", group_id, &states);
        (http, with_mallory.head.state_hash)
    }

    /// Alice adds Eve to `Admins` (NOT `Members`) and adds Dave to `Members`.
    /// Then `signer` signs `Members` v3 adding Mallory via `externalAuthority = Admins v2`.
    fn served_external_authority(&self, signer: &RosterUser) -> (MockRosterHttp, String) {
        let Self {
            alice, eve, dave, ..
        } = self;
        let rng = &mut TestRng(73);
        let founder = alice.root_signer();
        let a1 = init_group(rng, &founder, ADMIN_GRP, alice);
        let a2 = add_member(
            rng,
            &founder,
            &a1,
            &[(alice, "admin")],
            (eve, "admin"),
            &alice.enc_sk,
        );
        let m1 = init_group(rng, &founder, MEMBER_GRP, alice);
        let m2 = add_member(
            rng,
            &founder,
            &m1,
            &[(alice, "admin")],
            (dave, "member"),
            &alice.enc_sk,
        );
        let snap_m2 = snapshot_from_output(
            &m2,
            vec![alice.projection("admin"), dave.projection("member")],
            vec![],
        );
        let m3: SignedPrincipalPolicyOutput = build_add_group_member_policy(
            rng,
            &signer.root_signer(),
            &AddGroupMemberInput {
                context: GroupPolicyUpdateContext {
                    current: &snap_m2,
                    external_authority: Some(&a2.head),
                    signed_at: NOW_ISO,
                    container_mutations: None,
                },
                target_member: &self.mallory.projection("member"),
                target_encryption: &self.mallory.target(),
                current_member_targets: &[alice.target(), dave.target()],
                signer_encryption_secret_key: Some(&alice.enc_sk),
            },
        )
        .unwrap();
        let org = founded_by(rng, alice, [&a2, &m3]);

        let mut http = MockRosterHttp::new();
        for user in [alice, signer, dave, &self.mallory] {
            http.register_user(user);
        }
        http.register_policy("organization", ORG_ID, &[&org]);
        http.register_policy("group", ADMIN_GRP, &[&a1, &a2]);
        http.register_policy("group", MEMBER_GRP, &[&m1, &m2, &m3]);
        (http, m3.head.state_hash)
    }
}

struct Device {
    storage: NativeSqliteConnection,
    _dir: TempTestDir,
}

impl Device {
    /// Alice's device, which knows nobody else.
    fn of(alice: &RosterUser) -> Self {
        let dir = TempTestDir::new("unknown-signer");
        let mut storage = open_chacha_db(&dir, "engine.db", 0x11);
        let pin = alice.pin(IdentityPinProvenance::Link);
        let _ = upsert_trusted_user_identity_pin(&mut storage, &pin).unwrap();
        Self { storage, _dir: dir }
    }

    /// The signing key that the device has stored for a user.
    fn stored_key(&mut self, user_id: &str) -> Option<String> {
        get_trusted_user_identity_pin(&mut self.storage, ORIGIN, user_id)
            .unwrap()
            .map(|pin| pin.signing_key_fingerprint)
    }

    /// The newest version of Admins that the device has accepted.
    fn accepted_version(&mut self) -> Option<i64> {
        let held = get_principal_policy_checkpoint(&mut self.storage, "group", ADMIN_GRP).unwrap();
        match held?.pin {
            PrincipalPolicyPin::Pinned { version, .. } => Some(version),
            PrincipalPolicyPin::OwnerOnly => None,
        }
    }

    /// Reads Admins sending only the caller's own signer key (no directory users).
    /// `PolicyHistoryReadStep` itself resolves unknown signers into memory, checks
    /// them against authorizing projections, and commits them with the checkpoint.
    fn opens_admins(
        &mut self,
        (http, head): &mut (MockRosterHttp, String),
        alice: &RosterUser,
    ) -> Result<Vec<String>, SyncError> {
        let clock = FixedClock(1_775_100_000_000);
        let mut client = AdminHttpClient::new(ORIGIN, http, &clock)?;
        client.set_session(SessionContext {
            user_id: ALICE.to_owned(),
            token: "tok".to_owned(),
            issued_at_ms: clock.0,
            login_ws_ticket: None,
        })?;
        let signers = [signer_key(alice)];
        let request = PrincipalHistoryFetchRequest {
            organization_id: ORG_ID,
            principal_type: "group",
            principal_id: ADMIN_GRP,
            pinned_state_hash: Some(head),
            signers: &signers,
            external_authority: None,
            expected_references: &[],
            now_iso: NOW_ISO,
            now_epoch_ms: 1_775_100_000_000,
            stage_id: None,
        };
        fetch_and_verify_principal_policy_history(&mut self.storage, &mut client, &request)
            .map(|verified| verified.member_user_ids)
    }
}

fn signer_key(user: &RosterUser) -> PrincipalPolicySignerKey {
    PrincipalPolicySignerKey {
        user_id: user.user_id.to_owned(),
        signing_key_fingerprint: key_of(user),
        signing_public_key: user.root.signing_public_key.clone(),
    }
}

fn key_of(user: &RosterUser) -> String {
    user.pin(IdentityPinProvenance::Observed)
        .signing_key_fingerprint
}

#[test]
fn the_directory_does_not_decide_who_an_admin_is() {
    let people = People::new(&mut TestRng(70));
    let People {
        alice,
        eve,
        invented_eve,
        ..
    } = &people;
    let mut device = Device::of(alice);
    let mut server = people.served(ADMIN_GRP, invented_eve);
    let shown = device.opens_admins(&mut server, alice);
    assert!(matches!(shown, Err(SyncError::Keying(_))), "{shown:?}");
    let held = (device.stored_key(EVE), device.accepted_version());

    let mut honest = people.served(ADMIN_GRP, eve);
    let later = device.opens_admins(&mut honest, alice);
    assert_eq!(
        (held, later.is_ok()),
        ((None, None), true),
        "invented key {}, shown {shown:?}, later {later:?}",
        key_of(invented_eve)
    );
    assert_eq!(device.stored_key(EVE), Some(key_of(eve)));
}

#[test]
fn an_organization_with_two_admins_opens_on_a_new_device() {
    let people = People::new(&mut TestRng(70));
    let People { alice, eve, .. } = &people;
    let mut device = Device::of(alice);
    let mut server = people.served(ADMIN_GRP, eve);
    let shown = device.opens_admins(&mut server, alice).unwrap();
    assert!(shown.iter().any(|id| id == MALLORY), "{shown:?}");
    assert_eq!(device.stored_key(EVE), Some(key_of(eve)));
}

#[test]
fn device_signed_unpinned_admin_opens_and_rejects_invented_identity() {
    let people = People::new(&mut TestRng(74));
    let People {
        alice,
        eve,
        invented_eve,
        ..
    } = &people;
    let mut device = Device::of(alice);
    let mut forged = people.served_with_signer(ADMIN_GRP, invented_eve, true);
    let refused = device.opens_admins(&mut forged, alice);
    assert!(matches!(refused, Err(SyncError::Keying(_))), "{refused:?}");
    assert_eq!(device.stored_key(EVE), None);
    assert_eq!(device.accepted_version(), None);

    let mut honest = people.served_with_signer(ADMIN_GRP, eve, true);
    let shown = device.opens_admins(&mut honest, alice).unwrap();
    assert!(shown.iter().any(|id| id == MALLORY), "{shown:?}");
    assert_eq!(device.stored_key(EVE), Some(key_of(eve)));
}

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
