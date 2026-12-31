#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use tearleads_client::repos::device_enrollments::{
    get_pending_personal_org_rotation, get_user_device_enrollment,
};
use tearleads_core::canonical::{StringMap, device_signer_name};
use tearleads_core::hash::sha256_bytes;
use tearleads_core::identity::user_identity_bundle_fingerprint;
use zeroize::Zeroizing;

use super::admin_personal_org_rotation_fixtures::{
    ADMIN_GRP, ALICE, MEMBER_GRP, NOW_ISO, NOW_MS, ORG_ID, ORIGIN, StatefulPersonalOrgHttp,
};
use crate::admin::http::AdminHttpClient;
use crate::admin::personal_org_rotation::{
    OrgRotationContext, PendingPersonalOrgRotationFlushOutcome, PersonalOrgRotationActor,
    RotationPorts, flush_pending_personal_org_rotation, rotate_personal_org_after_device_removal,
};
use crate::admin::policy_mutations_ops::{
    InitialGroupPolicyInput, InitialOrgPolicyInput, build_initial_group_policy,
    build_initial_organization_policy,
};
use crate::admin::policy_types::{
    MemberEncryptionTarget, PrincipalGrantEntry, PrincipalProjectionEntry, PrincipalSigner,
};
use crate::auth::device_enrollment::{
    DeviceEnrollmentOutcome, EnrollUserDeviceInput, RootKeyMaterial, decode_enrollment_keys,
    decode_key_epoch_secrets, enroll_user_device,
};
use crate::auth::device_management::{
    DeviceMutationActor, RemoveUserDeviceInput, remove_user_device,
};
use crate::auth::tests::auth_device_enrollment_tests::{StatefulDeviceChainHttp, gen_root_keys};
use crate::blobs::PureRustBulkCrypto;
use crate::sync::crypto::derive_user_encryption_key_pair;
use crate::sync::hex_lower;
use crate::sync::http::{SessionContext, SyncHttpClient};
use crate::sync::ids::OrganizationId;
use crate::sync::projections_wire::HeldProjectionCitations;
use crate::sync::recipient_checkpoints::RecipientCheckpoints;
use crate::test_support::{FixedClock, TempTestDir, TestRng, open_chacha_db};

type TwoDevices = (
    RootKeyMaterial,
    TempTestDir,
    tearleads_sqlite::NativeSqliteConnection,
    TempTestDir,
    tearleads_sqlite::NativeSqliteConnection,
    StatefulPersonalOrgHttp,
);

fn setup_two_devices_removed_to_epoch2(rng: &mut TestRng) -> TwoDevices {
    setup_with_admin_grants(rng, &[])
}

#[allow(clippy::too_many_lines)]
pub(crate) fn setup_with_admin_grants(
    rng: &mut TestRng,
    initial_grants: &[PrincipalGrantEntry],
) -> TwoDevices {
    let root = gen_root_keys(rng);
    let mut chain_http = StatefulDeviceChainHttp::new();
    let clock = FixedClock(NOW_MS);

    let enroll = |db: &mut tearleads_sqlite::NativeSqliteConnection,
                  chain: &mut StatefulDeviceChainHttp,
                  rng: &mut TestRng,
                  label: &str| {
        let enroll_input = EnrollUserDeviceInput {
            user_id: ALICE,
            root_keys: &root,
            label: Some(label),
            descriptor: None,
            now_iso: NOW_ISO,
        };
        let outcome = if chain.links.is_empty() {
            chain.seed_genesis_for_db(db, ORIGIN, rng, &enroll_input)
        } else {
            let mut client = SyncHttpClient::new(ORIGIN, chain, &clock).unwrap();
            client
                .set_session(SessionContext {
                    user_id: ALICE.to_owned(),
                    token: "tok".to_owned(),
                    issued_at_ms: clock.0,
                    login_ws_ticket: None,
                })
                .unwrap();
            enroll_user_device(db, &mut client, &PureRustBulkCrypto, rng, &enroll_input).unwrap()
        };
        let DeviceEnrollmentOutcome::Enrolled {
            enrollment,
            chain_state_hash,
            key_epoch_secrets,
            ..
        } = outcome
        else {
            panic!("expected enrolled");
        };
        (enrollment.device_id, chain_state_hash, key_epoch_secrets)
    };

    let dir1 = TempTestDir::new("pers-rot-dev1");
    let mut db1 = open_chacha_db(&dir1, "d1.db", 0x11);
    let dir2 = TempTestDir::new("pers-rot-dev2");
    let mut db2 = open_chacha_db(&dir2, "d2.db", 0x22);
    let dir3 = TempTestDir::new("pers-rot-dev3");
    let mut db3 = open_chacha_db(&dir3, "d3.db", 0x33);

    let (_, ep1_hash, ep1_secrets) = enroll(&mut db1, &mut chain_http, rng, "dev1");
    let (dev2_id, _, _) = enroll(&mut db2, &mut chain_http, rng, "dev2");
    let (_, _, _) = enroll(&mut db3, &mut chain_http, rng, "dev3");

    // Seed personal org Admins, Members, and Org directory at userKeyEpoch = 1.
    let ep1_pair = derive_user_encryption_key_pair(&ep1_secrets[0]).unwrap();
    let alice_bundle_fp = user_identity_bundle_fingerprint(
        ORIGIN,
        ALICE,
        &root.signing_public_key,
        &root.recovery_public_key,
    );
    let alice_admin_proj = PrincipalProjectionEntry {
        user_id: ALICE.to_owned(),
        role: "admin".to_owned(),
        identity_bundle_fingerprint: alice_bundle_fp,
    };
    let alice_ep1_target = MemberEncryptionTarget {
        user_id: ALICE.to_owned(),
        user_device_state_hash: ep1_hash,
        user_key_epoch: 1,
        public_key: ep1_pair.public_key,
    };
    let root_signer = PrincipalSigner {
        user_id: ALICE,
        device_id: "root",
        signing_public_key: &root.signing_public_key,
        signing_secret_key: &root.signing_secret_key,
        checkpoints: RecipientCheckpoints::none(),
    };
    let mut rng_a = TestRng(71);
    let admins_v1 = build_initial_group_policy(
        &mut rng_a,
        &root_signer,
        &InitialGroupPolicyInput {
            group_id: ADMIN_GRP,
            payload_ciphertext: "admins",
            initial_projection: std::slice::from_ref(&alice_admin_proj),
            initial_member_targets: std::slice::from_ref(&alice_ep1_target),
            initial_grants,
            external_authority: None,
            signed_at: NOW_ISO,
        },
    )
    .unwrap();
    let mut rng_m = TestRng(72);
    let members_v1 = build_initial_group_policy(
        &mut rng_m,
        &root_signer,
        &InitialGroupPolicyInput {
            group_id: MEMBER_GRP,
            payload_ciphertext: "members",
            initial_projection: std::slice::from_ref(&alice_admin_proj),
            initial_member_targets: std::slice::from_ref(&alice_ep1_target),
            initial_grants: &[],
            external_authority: None,
            signed_at: NOW_ISO,
        },
    )
    .unwrap();
    let mut rng_o = TestRng(73);
    let org_v1 = build_initial_organization_policy(
        &mut rng_o,
        &root_signer,
        &InitialOrgPolicyInput {
            organization_id: ORG_ID,
            admin_group_id: ADMIN_GRP,
            member_group_id: MEMBER_GRP,
            group_heads: &[admins_v1.head.clone(), members_v1.head.clone()],
            founder_projection: &alice_admin_proj,
            founder_target: &alice_ep1_target,
            signed_at: NOW_ISO,
        },
    )
    .unwrap();

    // Device 1 removes Device 2 -> records pending_personal_org_rotations(2) in db1 and advances chain to epoch 2.
    let key_epoch = remove_device(&mut db1, &mut chain_http, rng, &root, &dev2_id);
    assert_eq!(key_epoch, 2);
    // Surviving Device 3 re-enrolls / logs in so it holds epoch 2 keys in db3, WITHOUT any pending marker!
    let _ = enroll(&mut db3, &mut chain_http, rng, "dev3");
    assert_eq!(
        get_pending_personal_org_rotation(&mut db3, ORIGIN, ALICE).unwrap(),
        None
    );

    let http = StatefulPersonalOrgHttp::from_initial(chain_http, &org_v1, &admins_v1, &members_v1);
    (root, dir1, db1, dir3, db3, http)
}

/// The device whose rows are in `db` removes `device_id`: the user's new key epoch.
pub(crate) fn remove_device(
    db: &mut tearleads_sqlite::NativeSqliteConnection,
    chain: &mut StatefulDeviceChainHttp,
    rng: &mut TestRng,
    root: &RootKeyMaterial,
    device_id: &str,
) -> u32 {
    let clock = FixedClock(NOW_MS);
    let mut client = SyncHttpClient::new(ORIGIN, chain, &clock).unwrap();
    client
        .set_session(SessionContext {
            user_id: ALICE.to_owned(),
            token: "tok".to_owned(),
            issued_at_ms: clock.0,
            login_ws_ticket: None,
        })
        .unwrap();
    let row = get_user_device_enrollment(db, ORIGIN, ALICE)
        .unwrap()
        .unwrap();
    let keys = decode_enrollment_keys(&row).unwrap();
    remove_user_device(
        db,
        &mut client,
        &PureRustBulkCrypto,
        rng,
        &RemoveUserDeviceInput {
            user_id: ALICE,
            root_signing_public_key: &root.signing_public_key,
            root_recovery_public_key: &root.recovery_public_key,
            actor: DeviceMutationActor::device(&keys, None),
            target_device_id: device_id,
            now_iso: NOW_ISO,
        },
    )
    .unwrap()
    .key_epoch
}

pub(crate) struct DeviceActorMaterial {
    pub(crate) device_id: String,
    pub(crate) signer_device_id: String,
    pub(crate) signing_public_key: Vec<u8>,
    pub(crate) signing_secret_key: Zeroizing<Vec<u8>>,
    pub(crate) user_keys: StringMap<Zeroizing<Vec<u8>>>,
}

impl DeviceActorMaterial {
    pub(crate) fn actor<'a>(&'a self, root: &'a RootKeyMaterial) -> PersonalOrgRotationActor<'a> {
        PersonalOrgRotationActor {
            user_id: ALICE,
            root_signing_public_key: &root.signing_public_key,
            root_recovery_public_key: &root.recovery_public_key,
            signer_device_id: &self.signer_device_id,
            device_id: Some(&self.device_id),
            signer_signing_public_key: &self.signing_public_key,
            signer_signing_secret_key: &self.signing_secret_key,
            user_secret_keys_by_fingerprint: self.user_keys.clone(),
        }
    }
}

pub(crate) fn build_user_keys_map(
    db: &mut tearleads_sqlite::NativeSqliteConnection,
) -> DeviceActorMaterial {
    let row = get_user_device_enrollment(db, ORIGIN, ALICE)
        .unwrap()
        .unwrap();
    let keys = decode_enrollment_keys(&row).unwrap();
    let secrets = decode_key_epoch_secrets(&row.key_epoch_secrets).unwrap();
    let mut map = StringMap::new();
    for secret in &secrets {
        let pair = derive_user_encryption_key_pair(secret).unwrap();
        let fp = hex_lower(&sha256_bytes(&pair.public_key));
        let _ = map.insert(fp, pair.secret_key);
    }
    let signer_device_id = device_signer_name(&keys.device_id, &row.chain_state_hash).unwrap();
    DeviceActorMaterial {
        device_id: keys.device_id,
        signer_device_id,
        signing_public_key: keys.signing_public_key,
        signing_secret_key: keys.signing_secret_key,
        user_keys: map,
    }
}

pub(crate) fn admin_client<'a>(
    http: &'a mut StatefulPersonalOrgHttp,
    clock: &'a FixedClock,
) -> AdminHttpClient<'a, StatefulPersonalOrgHttp, FixedClock> {
    let mut client = AdminHttpClient::new(ORIGIN, http, clock).unwrap();
    client
        .set_session(SessionContext {
            user_id: ALICE.to_owned(),
            token: "tok".to_owned(),
            issued_at_ms: clock.0,
            login_ws_ticket: None,
        })
        .unwrap();
    client
}

pub(crate) fn run_flush(
    db: &mut tearleads_sqlite::NativeSqliteConnection,
    http: &mut StatefulPersonalOrgHttp,
    rng: &mut TestRng,
    held: &mut HeldProjectionCitations,
    actor: &PersonalOrgRotationActor<'_>,
) -> Result<PendingPersonalOrgRotationFlushOutcome, crate::sync::SyncError> {
    let clock = FixedClock(NOW_MS);
    let mut client = admin_client(http, &clock);
    let mut ports = RotationPorts {
        storage: db,
        client: &mut client,
        crypto: &PureRustBulkCrypto,
        rng,
        held,
    };
    flush_pending_personal_org_rotation(
        &mut ports,
        &OrgRotationContext {
            actor,
            organization_id: OrganizationId::new(ORG_ID),
            now_ms: NOW_MS,
            now_iso: NOW_ISO,
        },
        None,
    )
}

#[test]
fn pending_marker_survives_503_and_clears_when_flush_rotates_personal_org() {
    let mut rng = TestRng(61);
    let (root, _dir1, mut db1, _dir3, _db3, mut http) =
        setup_two_devices_removed_to_epoch2(&mut rng);
    assert_eq!(
        get_pending_personal_org_rotation(&mut db1, ORIGIN, ALICE).unwrap(),
        Some(2)
    );
    let mat = build_user_keys_map(&mut db1);
    let actor = mat.actor(&root);
    let mut held = HeldProjectionCitations::default();

    // 1) Offline 503 fails flush and leaves durable pending marker intact!
    http.commit_failure = Some(503);
    let err = run_flush(&mut db1, &mut http, &mut rng, &mut held, &actor).unwrap_err();
    assert!(matches!(
        err,
        crate::sync::SyncError::HttpStatus(http) if http.status == 503
    ));
    assert_eq!(
        get_pending_personal_org_rotation(&mut db1, ORIGIN, ALICE).unwrap(),
        Some(2)
    );

    // 2) Online retry recovers pending Admins journal, rotates Members to epoch 2, clears marker!
    http.commit_failure = None;
    let outcome = run_flush(&mut db1, &mut http, &mut rng, &mut held, &actor).unwrap();
    assert!(matches!(
        outcome,
        PendingPersonalOrgRotationFlushOutcome::Rotated {
            rotated_admins: true,
            rotated_members: true,
            ..
        }
    ));
    assert_eq!(
        get_pending_personal_org_rotation(&mut db1, ORIGIN, ALICE).unwrap(),
        None
    );
    assert_eq!(
        http.admins_entries.last().unwrap().4[0]["userKeyEpoch"].as_u64(),
        Some(2)
    );
    assert_eq!(
        http.members_entries.last().unwrap().4[0]["userKeyEpoch"].as_u64(),
        Some(2)
    );
    assert_eq!(http.commit_count, 2);
}

#[test]
fn surviving_device_without_marker_detects_stale_envelopes_and_rotates() {
    let mut rng = TestRng(62);
    let (root, _dir1, _db1, _dir3, mut db3, mut http) =
        setup_two_devices_removed_to_epoch2(&mut rng);
    assert_eq!(
        get_pending_personal_org_rotation(&mut db3, ORIGIN, ALICE).unwrap(),
        None
    );
    let mat = build_user_keys_map(&mut db3);
    let actor = mat.actor(&root);
    let mut held = HeldProjectionCitations::default();
    let outcome = run_flush(&mut db3, &mut http, &mut rng, &mut held, &actor).unwrap();
    assert!(matches!(
        outcome,
        PendingPersonalOrgRotationFlushOutcome::Rotated {
            rotated_admins: true,
            rotated_members: true,
            ..
        }
    ));
    assert_eq!(
        http.admins_entries.last().unwrap().4[0]["userKeyEpoch"].as_u64(),
        Some(2)
    );
    assert_eq!(
        http.members_entries.last().unwrap().4[0]["userKeyEpoch"].as_u64(),
        Some(2)
    );
    let again = run_flush(&mut db3, &mut http, &mut rng, &mut held, &actor).unwrap();
    assert!(matches!(
        again,
        PendingPersonalOrgRotationFlushOutcome::None
    ));
    assert_eq!(http.commit_count, 2);
}

#[test]
fn concurrent_409_conflicts_retry_bounded_and_clear_pending_marker() {
    let mut rng = TestRng(63);
    let (root, _dir1, mut db1, _dir3, mut db3, mut http) =
        setup_two_devices_removed_to_epoch2(&mut rng);
    let mat1 = build_user_keys_map(&mut db1);
    let actor1 = mat1.actor(&root);
    let mut held = HeldProjectionCitations::default();

    // Two 409 conflicts (e.g. sibling device racing Admins and Members) recover cleanly.
    http.refusals = vec![409, 409];
    let outcome = run_flush(&mut db1, &mut http, &mut rng, &mut held, &actor1).unwrap();
    assert!(matches!(
        outcome,
        PendingPersonalOrgRotationFlushOutcome::Rotated {
            rotated_admins: true,
            rotated_members: true,
            ..
        }
    ));
    assert_eq!(
        get_pending_personal_org_rotation(&mut db1, ORIGIN, ALICE).unwrap(),
        None
    );

    // Bounded retry: 3 consecutive 409s exceed MAX_CONFLICT_RETRIES and surface 409.
    let mut rng2 = TestRng(64);
    let (root2, _d1, mut db1_b, _d3, _db3_b, mut http2) =
        setup_two_devices_removed_to_epoch2(&mut rng2);
    let mat2 = build_user_keys_map(&mut db1_b);
    let actor2 = mat2.actor(&root2);
    http2.refusals = vec![409, 409, 409];
    let err = run_flush(&mut db1_b, &mut http2, &mut rng2, &mut held, &actor2).unwrap_err();
    assert!(
        err.is_http_status(409),
        "expected 409 after bound, got {err:?}"
    );
    assert_eq!(
        get_pending_personal_org_rotation(&mut db1_b, ORIGIN, ALICE).unwrap(),
        Some(2)
    );

    // Sibling db3 also settles cleanly once personal org is already at epoch 2.
    let mat3 = build_user_keys_map(&mut db3);
    let actor3 = mat3.actor(&root);
    let res3 = run_flush(&mut db3, &mut http, &mut rng, &mut held, &actor3).unwrap();
    assert!(matches!(res3, PendingPersonalOrgRotationFlushOutcome::None));
}

#[test]
fn admins_commits_then_members_409_skips_re_rotating_admins_even_with_unconditional_epoch() {
    let mut rng = TestRng(65);
    let (root, _dir1, mut db1, _dir3, _db3, mut http) =
        setup_two_devices_removed_to_epoch2(&mut rng);
    let mat1 = build_user_keys_map(&mut db1);
    let actor1 = mat1.actor(&root);
    let mut held = HeldProjectionCitations::default();
    let clock = FixedClock(NOW_MS);

    // 1st commit (Admins) succeeds, 2nd commit (Members) hits 409, 3rd commit (Members retry) succeeds.
    http.refusals = vec![200, 409];
    let mut client = admin_client(&mut http, &clock);
    let mut ports = RotationPorts {
        storage: &mut db1,
        client: &mut client,
        crypto: &PureRustBulkCrypto,
        rng: &mut rng,
        held: &mut held,
    };
    let outcome = rotate_personal_org_after_device_removal(
        &mut ports,
        &OrgRotationContext {
            actor: &actor1,
            organization_id: OrganizationId::new(ORG_ID),
            now_ms: NOW_MS,
            now_iso: NOW_ISO,
        },
        None,
    )
    .unwrap();
    drop(client);
    assert!(!outcome.skipped);
    assert!(outcome.rotated_admins);
    assert!(outcome.rotated_members);
    // Exactly 2 commits total: Admins was NOT rotated a second time on retry!
    assert_eq!(http.commit_count, 2);
    // 409 conflict retry re-fetches own device chain via refresh_own_devices.
    assert!(
        http.auth_fetches >= 2,
        "409 conflict retry must refresh own devices, saw {} auth fetches",
        http.auth_fetches
    );
}
