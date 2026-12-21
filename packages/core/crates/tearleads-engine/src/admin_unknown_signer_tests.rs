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
    build_rotate_group_key_policy,
};
use crate::admin::policy_types::{PrincipalSigner, SignedPrincipalPolicyOutput};
use crate::admin_policy_tests::snapshot_from_output;
use crate::admin_roster_vouching_fixtures::{
    ADMIN_GRP, ALICE, DAVE, EVE, MEMBER_GRP, MockRosterHttp, NOW_ISO, ORG_ID, ORIGIN, RosterUser,
    add_member, init_group,
};
use crate::admin_roster_vouching_tests::founded_by;
use crate::sync::SyncError;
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
    pub(crate) fn served_external_authority(
        &self,
        signer: &RosterUser,
    ) -> (MockRosterHttp, String) {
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

/// A caller-supplied root signer (not yet pinned in SQLite) who signs genesis with
/// their root key and a successor with an enrolled device key MUST succeed when the
/// server serves their real identity and fail with `Keying` when it substitutes another.
#[test]
fn caller_supplied_unpinned_root_signer_can_follow_own_device_signed_successor() {
    let people = People::new(&mut TestRng(78));
    let alice = &people.alice;
    let dave = &people.dave;
    let fake_alice = RosterUser::create(&mut TestRng(79), ALICE);
    let rng = &mut TestRng(80);
    let v1 = init_group(rng, &alice.root_signer(), ADMIN_GRP, alice);
    let dev_id = alice.device_signer_id();
    let dev_signer = PrincipalSigner {
        device_id: &dev_id,
        signing_public_key: &alice.device_sig_pk,
        signing_secret_key: &alice.device_sig_sk,
        ..alice.root_signer()
    };
    let v2 = add_member(
        rng,
        &dev_signer,
        &v1,
        &[(alice, "admin")],
        (dave, "member"),
        &alice.enc_sk,
    );
    let mut forged = MockRosterHttp::new();
    forged.register_user(&fake_alice);
    forged.register_policy("group", ADMIN_GRP, &[&v1, &v2]);
    let mut device = Device::unpinned();
    let err = device.opens_admins(&mut (forged, v2.head.state_hash.clone()), alice);
    assert!(matches!(err, Err(SyncError::Keying(_))), "{err:?}");
    assert_eq!(device.stored_key(ALICE), None);

    let mut honest = MockRosterHttp::new();
    honest.register_user(alice);
    honest.register_policy("group", ADMIN_GRP, &[&v1, &v2]);
    let members = device
        .opens_admins(&mut (honest, v2.head.state_hash), alice)
        .unwrap();
    assert!(members.iter().any(|id| id == DAVE), "{members:?}");
    assert_eq!(device.stored_key(ALICE), Some(key_of(alice)));
}

/// An unpinned caller supplying their root key in `signers` MUST also be able to
/// verify a history whose genesis state (`v1`) was signed by their enrolled device key.
#[test]
fn caller_supplied_unpinned_root_signer_can_verify_own_device_signed_genesis() {
    let people = People::new(&mut TestRng(84));
    let alice = &people.alice;
    let fake_alice = RosterUser::create(&mut TestRng(85), ALICE);
    let rng = &mut TestRng(86);
    let dev_id = alice.device_signer_id();
    let dev_signer = PrincipalSigner {
        device_id: &dev_id,
        signing_public_key: &alice.device_sig_pk,
        signing_secret_key: &alice.device_sig_sk,
        ..alice.root_signer()
    };
    let v1 = init_group(rng, &dev_signer, ADMIN_GRP, alice);
    let mut forged = MockRosterHttp::new();
    forged.register_user(&fake_alice);
    forged.register_policy("group", ADMIN_GRP, &[&v1]);
    let mut device = Device::unpinned();
    let err = device.opens_admins(&mut (forged, v1.head.state_hash.clone()), alice);
    assert!(matches!(err, Err(SyncError::Keying(_))), "{err:?}");
    assert_eq!(device.stored_key(ALICE), None);

    let mut honest = MockRosterHttp::new();
    honest.register_user(alice);
    honest.register_policy("group", ADMIN_GRP, &[&v1]);
    let members = device
        .opens_admins(&mut (honest, v1.head.state_hash), alice)
        .unwrap();
    assert!(members.iter().any(|id| id == ALICE), "{members:?}");
    assert_eq!(device.stored_key(ALICE), Some(key_of(alice)));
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
    let mut states = vec![init_group(rng, &founder, ADMIN_GRP, alice)];
    states.push(add_member(
        rng,
        &founder,
        states.last().unwrap(),
        &[(alice, "admin")],
        (eve, "admin"),
        &alice.enc_sk,
    ));
    let projection = vec![alice.projection("admin"), eve.projection("admin")];
    let targets = [alice.target(), eve.target()];
    let rotate_with =
        |rng: &mut TestRng, prev: &SignedPrincipalPolicyOutput, signer: &PrincipalSigner<'_>| {
            let snap = snapshot_from_output(prev, projection.clone(), vec![]);
            let ctx = GroupPolicyUpdateContext {
                current: &snap,
                external_authority: None,
                signed_at: NOW_ISO,
                container_mutations: None,
            };
            build_rotate_group_key_policy(rng, signer, &ctx, &targets).unwrap()
        };
    // v3 on page 1: signed by unpinned Eve's ROOT key.
    let v3 = rotate_with(rng, states.last().unwrap(), &eve.root_signer());
    states.push(v3);
    // Advance past MockRosterHttp's 32-entry page boundary (v4..v34).
    for _ in 4..=34 {
        let next = rotate_with(rng, states.last().unwrap(), &founder);
        states.push(next);
    }
    // v35 on page 2: signed by unpinned Eve's DEVICE key.
    let eve_dev_id = eve.device_signer_id();
    let eve_dev_signer = PrincipalSigner {
        device_id: &eve_dev_id,
        signing_public_key: &eve.device_sig_pk,
        signing_secret_key: &eve.device_sig_sk,
        ..eve.root_signer()
    };
    let v35 = rotate_with(rng, states.last().unwrap(), &eve_dev_signer);
    states.push(v35);

    let head = states.last().unwrap().head.state_hash.clone();
    let state_refs: Vec<_> = states.iter().collect();
    let mut http = MockRosterHttp::new();
    http.register_user(alice);
    http.register_user(eve);
    http.register_policy("group", ADMIN_GRP, &state_refs);

    let mut device = Device::of(alice);
    let members = device.opens_admins(&mut (http, head), alice).unwrap();
    assert!(members.iter().any(|id| id == EVE), "{members:?}");
    assert_eq!(device.stored_key(EVE), Some(key_of(eve)));
    assert_eq!(device.accepted_version(), Some(35));
}
