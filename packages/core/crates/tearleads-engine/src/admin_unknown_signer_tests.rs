#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

//! The server says who an admin is whom this device has not met, and signs in their name.

use tearleads_client::repos::checkpoints::{PrincipalPolicyPin, get_principal_policy_checkpoint};
use tearleads_client::repos::identity_pins::{
    IdentityPinProvenance, upsert_trusted_user_identity_pin,
};
use tearleads_client::repos::org_identity_pins::get_effective_user_identity_pin;
use tearleads_core::keying::{KeyingRefusal, KeyingRefusalKind, KeyingVerificationCode};
use tearleads_sqlite::NativeSqliteConnection;

use crate::admin::http::AdminHttpClient;
use crate::admin::policy_history::{PrincipalHistoryFetchRequest, read_principal_history};
use crate::admin::policy_types::{PrincipalSigner, SignedPrincipalPolicyOutput};
use crate::admin_roster_vouching_fixtures::{
    ADMIN_GRP, ALICE, DAVE, EVE, MEMBER_GRP, MockRosterHttp, NOW_ISO, ORG_ID, ORIGIN, RosterUser,
    add_member, init_group,
};
use crate::admin_roster_vouching_tests::founded_by;
use crate::admin_roster_vouching_unknown_signer_tests::{
    build_group_chain, mock_org_http, rotate_group,
};
use crate::sync::SyncError;
use crate::sync::held_people_fixtures::has_seen_other_devices;
use crate::sync::http::SessionContext;
use crate::sync::principal_sync::PrincipalPolicySignerKey;
use crate::test_support::{FixedClock, TempTestDir, TestRng, open_chacha_db};

/// Somebody whom the server made up altogether.
pub(crate) const MALLORY: &str = "99999999-9999-4999-8999-999999999999";

/// Alice founded the organization, made Eve an admin, and added Dave.
pub(crate) struct People {
    pub(crate) alice: RosterUser,
    pub(crate) eve: RosterUser,
    /// Eve's ID with keys of the server. What others have signed about Eve stays as it is.
    pub(crate) invented_eve: RosterUser,
    pub(crate) dave: RosterUser,
    pub(crate) mallory: RosterUser,
}

impl People {
    pub(crate) fn new(rng: &mut TestRng) -> Self {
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
    pub(crate) fn served(&self, group_id: &str, signer: &RosterUser) -> (MockRosterHttp, String) {
        self.served_with_signer(group_id, signer, false)
    }

    pub(crate) fn served_with_signer(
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
        let dev_id = signer.device_signer_id();
        let last_signer = if use_device_signer {
            device_signer_of(signer, &dev_id)
        } else {
            signer.root_signer()
        };
        let states = build_group_chain(
            rng,
            group_id,
            alice,
            &[
                (&founder, &[(alice, "admin")], (eve, "admin"), &alice.enc_sk),
                (
                    &founder,
                    &[(alice, "admin"), (eve, "admin")],
                    (dave, "member"),
                    &alice.enc_sk,
                ),
                (
                    &last_signer,
                    &[(alice, "admin"), (eve, "admin"), (dave, "member")],
                    (&self.mallory, "admin"),
                    &eve.enc_sk,
                ),
            ],
        );
        let with_mallory = states.last().unwrap();
        let other_id = if group_id == MEMBER_GRP {
            ADMIN_GRP
        } else {
            MEMBER_GRP
        };
        let other = init_group(rng, &founder, other_id, alice);
        let (admins_head, members_head) = if group_id == MEMBER_GRP {
            (&other, with_mallory)
        } else {
            (with_mallory, &other)
        };
        let org = founded_by(rng, alice, [admins_head, members_head]);

        let state_refs: Vec<_> = states.iter().collect();
        let http = mock_org_http(
            &[alice, signer, dave, &self.mallory],
            Some(&org),
            &[(other_id, &[&other]), (group_id, &state_refs)],
        );
        (http, with_mallory.head.state_hash.clone())
    }
}

pub(crate) struct Device {
    pub(crate) storage: NativeSqliteConnection,
    _dir: TempTestDir,
}

impl Device {
    /// Device with no pre-existing identity pins at all (caller key supplied only via `signers`).
    pub(crate) fn unpinned() -> Self {
        let dir = TempTestDir::new("unknown-signer-unpinned");
        let storage = open_chacha_db(&dir, "engine.db", 0x11);
        Self { storage, _dir: dir }
    }

    /// Alice's device, which knows nobody else.
    pub(crate) fn of(alice: &RosterUser) -> Self {
        let mut device = Self::unpinned();
        let pin = alice.pin(IdentityPinProvenance::Link);
        let _ = upsert_trusted_user_identity_pin(&mut device.storage, &pin).unwrap();
        device
    }

    /// The signing key that the device has stored for a user.
    pub(crate) fn stored_key(&mut self, user_id: &str) -> Option<String> {
        get_effective_user_identity_pin(&mut self.storage, ORIGIN, Some(ORG_ID), user_id)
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
    fn opens_admins(
        &mut self,
        server: &mut (MockRosterHttp, String),
        alice: &RosterUser,
    ) -> Result<Vec<String>, SyncError> {
        self.opens_admins_mode(server, alice, false)
    }

    fn opens_admins_mode(
        &mut self,
        (http, head): &mut (MockRosterHttp, String),
        alice: &RosterUser,
        is_shared: bool,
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
        read_principal_history(&mut self.storage, &mut client, &request, is_shared)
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

pub(crate) fn key_of(user: &RosterUser) -> String {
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

/// This device knows Eve, and has seen other devices of hers than the server shows. The error
/// names her, and not a signer that nobody knows.
#[test]
fn a_second_history_of_a_known_signers_devices_is_the_servers_fault() {
    let people = People::new(&mut TestRng(75));
    let mut device = Device::of(&people.alice);
    let eve = people.eve.pin(IdentityPinProvenance::Link);
    let _ = upsert_trusted_user_identity_pin(&mut device.storage, &eve).unwrap();
    let mut served = people.served_with_signer(ADMIN_GRP, &people.eve, true);
    has_seen_other_devices(&mut device.storage, EVE);

    let refused = device.opens_admins(&mut served, &people.alice);
    let Err(SyncError::Keying(KeyingRefusal { kind, message, .. })) = refused else {
        panic!("{refused:?}");
    };
    let forked = KeyingRefusalKind::Verification(KeyingVerificationCode::Equivocation);
    assert_eq!(kind, forked, "{message}");
    assert!(
        message.contains(&format!("devices served for user {EVE} are refused")),
        "{message}"
    );
    assert_eq!(device.accepted_version(), None);
}

fn device_signer_of<'a>(user: &'a RosterUser, dev_id: &'a str) -> PrincipalSigner<'a> {
    PrincipalSigner {
        device_id: dev_id,
        signing_public_key: &user.device_sig_pk,
        signing_secret_key: &user.device_sig_sk,
        ..user.root_signer()
    }
}

fn assert_seeded_caller_policy(
    alice: &RosterUser,
    fake_alice: &RosterUser,
    forged_states: &[&SignedPrincipalPolicyOutput],
    honest_states: &[&SignedPrincipalPolicyOutput],
    expected_member: &str,
) {
    let forged_head = forged_states.last().unwrap().head.state_hash.clone();
    let forged = mock_org_http(&[fake_alice], None, &[(ADMIN_GRP, forged_states)]);
    let mut device = Device::unpinned();
    let err = device.opens_admins(&mut (forged, forged_head), alice);
    assert!(
        matches!(
            err,
            Err(SyncError::Keying(KeyingRefusal {
                kind: KeyingRefusalKind::Verification(KeyingVerificationCode::HashMismatch),
                ..
            }))
        ),
        "expected HashMismatch from check_held_signer_identities, got {err:?}"
    );
    assert_eq!(device.stored_key(ALICE), None);

    let honest_head = honest_states.last().unwrap().head.state_hash.clone();
    let honest = mock_org_http(&[alice], None, &[(ADMIN_GRP, honest_states)]);
    let members = device
        .opens_admins(&mut (honest, honest_head), alice)
        .unwrap();
    assert!(
        members.iter().any(|id| id == expected_member),
        "{members:?}"
    );
    assert_eq!(device.stored_key(ALICE), Some(key_of(alice)));
}

/// A caller-supplied root signer (not yet pinned in SQLite) who signs genesis with
/// their root key and a successor with an enrolled device key MUST succeed when the
/// server serves their real identity and fail with `HashMismatch` when a forged
/// successor is signed by a substituted identity.
#[test]
fn caller_supplied_unpinned_root_signer_can_follow_own_device_signed_successor() {
    let people = People::new(&mut TestRng(78));
    let (alice, dave) = (&people.alice, &people.dave);
    let fake_alice = RosterUser::create(&mut TestRng(79), ALICE);
    let rng = &mut TestRng(80);
    let v1 = init_group(rng, &alice.root_signer(), ADMIN_GRP, alice);
    let (dev_id, fake_dev_id) = (alice.device_signer_id(), fake_alice.device_signer_id());
    let [v2_forged, v2_honest] = [
        device_signer_of(&fake_alice, &fake_dev_id),
        device_signer_of(alice, &dev_id),
    ]
    .map(|signer| {
        add_member(
            rng,
            &signer,
            &v1,
            &[(alice, "admin")],
            (dave, "member"),
            &alice.enc_sk,
        )
    });
    assert_seeded_caller_policy(
        alice,
        &fake_alice,
        &[&v1, &v2_forged],
        &[&v1, &v2_honest],
        DAVE,
    );
}

/// An unpinned caller supplying their root key in `signers` MUST also be able to
/// verify a history whose genesis state (`v1`) was signed by their enrolled device key,
/// while rejecting a forged device-signed genesis with `HashMismatch`.
#[test]
fn caller_supplied_unpinned_root_signer_can_verify_own_device_signed_genesis() {
    let people = People::new(&mut TestRng(84));
    let alice = &people.alice;
    let fake_alice = RosterUser::create(&mut TestRng(85), ALICE);
    let rng = &mut TestRng(86);
    let (dev_id, fake_dev_id) = (alice.device_signer_id(), fake_alice.device_signer_id());
    let v1_forged = init_group(
        rng,
        &device_signer_of(&fake_alice, &fake_dev_id),
        ADMIN_GRP,
        &fake_alice,
    );
    let v1_honest = init_group(rng, &device_signer_of(alice, &dev_id), ADMIN_GRP, alice);
    assert_seeded_caller_policy(alice, &fake_alice, &[&v1_forged], &[&v1_honest], ALICE);
}

/// An unpinned, unseeded founder who signed genesis (`v1`) and later signs `v4` after
/// a pinned admin signs `v3` MUST NOT be fetched as a held signer (which would raise a
/// false `HashMismatch` at `idx == 0`). Shared-org reads report a non-keying protocol
/// error with zero pins and zero checkpoints stored.
#[test]
fn unpinned_founder_after_pinned_intermediate_is_not_blamed_as_hash_mismatch() {
    let people = People::new(&mut TestRng(89));
    let (alice, founder_user, dave, mallory) =
        (&people.alice, &people.eve, &people.dave, &people.mallory);
    let rng = &mut TestRng(90);
    let founder = founder_user.root_signer();
    let alice_root = alice.root_signer();
    let states = build_group_chain(
        rng,
        ADMIN_GRP,
        founder_user,
        &[
            (
                &founder,
                &[(founder_user, "admin")],
                (alice, "admin"),
                &founder_user.enc_sk,
            ),
            (
                &alice_root,
                &[(founder_user, "admin"), (alice, "admin")],
                (dave, "member"),
                &alice.enc_sk,
            ),
            (
                &founder,
                &[(founder_user, "admin"), (alice, "admin"), (dave, "member")],
                (mallory, "member"),
                &founder_user.enc_sk,
            ),
        ],
    );
    let state_refs: Vec<_> = states.iter().collect();
    let http = mock_org_http(
        &[founder_user, alice, dave, mallory],
        None,
        &[(ADMIN_GRP, &state_refs)],
    );
    let head = states.last().unwrap().head.state_hash.clone();
    let mut device = Device::of(alice);
    let err = device
        .opens_admins_mode(&mut (http, head), alice, true)
        .unwrap_err();
    assert!(matches!(err, SyncError::Protocol(_)), "{err:?}");
    assert_eq!(device.stored_key(EVE), None);
    assert_eq!(device.accepted_version(), None);
}

/// Across multiple policy pages (>32 states), an unpinned admin who signs page 1 with
/// their root key and page 2 with an enrolled device key upgrades their in-memory
/// held identity with their verified device chain and commits atomically on finish.
#[test]
fn multi_page_unpinned_admin_upgrades_from_root_on_page_one_to_device_on_page_two() {
    let people = People::new(&mut TestRng(87));
    let People { alice, eve, .. } = &people;
    let rng = &mut TestRng(88);
    let founder = alice.root_signer();
    let mut states = build_group_chain(
        rng,
        ADMIN_GRP,
        alice,
        &[(&founder, &[(alice, "admin")], (eve, "admin"), &alice.enc_sk)],
    );
    let cur = [(alice, "admin"), (eve, "admin")];
    // v3 on page 1: signed by unpinned Eve's ROOT key.
    let v3 = rotate_group(rng, &eve.root_signer(), states.last().unwrap(), &cur, None);
    states.push(v3);
    // Advance past MockRosterHttp's 32-entry page boundary (v4..v34).
    for _ in 4..=34 {
        let next = rotate_group(rng, &founder, states.last().unwrap(), &cur, None);
        states.push(next);
    }
    // v35 on page 2: signed by unpinned Eve's DEVICE key.
    let eve_dev_id = eve.device_signer_id();
    let v35 = rotate_group(
        rng,
        &device_signer_of(eve, &eve_dev_id),
        states.last().unwrap(),
        &cur,
        None,
    );
    states.push(v35);

    let head = states.last().unwrap().head.state_hash.clone();
    let state_refs: Vec<_> = states.iter().collect();
    let http = mock_org_http(&[alice, eve], None, &[(ADMIN_GRP, &state_refs)]);
    let mut device = Device::of(alice);
    let members = device.opens_admins(&mut (http, head), alice).unwrap();
    assert!(members.iter().any(|id| id == EVE), "{members:?}");
    assert_eq!(device.stored_key(EVE), Some(key_of(eve)));
    assert_eq!(device.accepted_version(), Some(35));
}
