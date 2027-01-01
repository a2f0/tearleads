//! A rotation of the personal organization's keys gives every container that the
//! group may open a new key. It must not do that from an older state of one.
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use serde_json::{Value, json};
use tearleads_client::repos::checkpoints::{
    AccessManifestCheckpoint, advance_access_manifest_checkpoint,
    advance_principal_policy_checkpoint,
};
use tearleads_client::repos::incidents::list_security_incidents;
use tearleads_core::keying::KeyingVerificationCode;
use tearleads_sqlite::NativeSqliteConnection;

use super::admin_personal_org_rotation_fixtures::{
    ADMIN_GRP, ALICE, NOW_ISO, NOW_MS, ORG_ID, StatefulPersonalOrgHttp, container_owner,
    enroll_dev4,
};
use super::admin_personal_org_rotation_tests::{
    DeviceActorMaterial, build_user_keys_map, remove_device, run_flush, setup_with_admin_grants,
};
use crate::admin::member_key_look::UnfinishedKeyLook;
use crate::admin::personal_org_rotation::{
    OrgRotationContext, PersonalOrgRotationActor, RotationPorts,
};
use crate::admin::policy_types::PrincipalGrantEntry;
use crate::admin::shared_org_rotation::rotate_stale_shared_org_groups;
use crate::auth::device_enrollment::RootKeyMaterial;
use crate::blobs::PureRustBulkCrypto;
use crate::sync::ids::OrganizationId;
use crate::sync::mutations::{
    ContainerShareRecipient, GroupPrincipalPolicyRef, rebase_container_writer_projection,
};
use crate::sync::projections_wire::HeldProjectionCitations;
use crate::sync::tests::sync_container_query_helpers::share_container_to;
use crate::sync::tests::sync_container_stale_projection_helpers::{assert_refused, folder_in};
use crate::sync::tests::sync_container_test_helpers::{SplitMixRng, UserActor, make_root_plan};
use crate::sync::tests::sync_folder_deletion_helpers::sign_deletion;
use crate::sync::{SyncError, hex_lower};
use crate::test_support::{FixedClock, TempTestDir, TestRng};

const CONTAINER_ID: &str = "55555555-5555-4555-8555-555555555555";
const LIVE_ID: &str = "55555555-5555-4555-8555-555555555556";
const HOME_ID: &str = "66666666-6666-4666-8666-666666666666";

#[test]
fn a_rotation_gives_no_key_to_a_container_older_than_the_one_verified() {
    for (newest_verified, commits) in [(None, 1), (Some(2), 0)] {
        let mut rng = TestRng(61);
        let grant = PrincipalGrantEntry {
            container_id: CONTAINER_ID.to_owned(),
            access_level: "admin".to_owned(),
        };
        let (root, _dir1, mut db, _dir3, _db3, mut http) =
            setup_with_admin_grants(&mut rng, &[grant]);
        let mut mat = build_user_keys_map(&mut db);

        let alice = container_owner(&mut rng, &mut mat);
        http.container = make_root_plan(&mut rng, ORG_ID, CONTAINER_ID, &alice).writer_projection;
        if let Some(epoch) = newest_verified {
            let _ = advance_access_manifest_checkpoint(
                &mut db,
                &AccessManifestCheckpoint {
                    object_kind: "container".to_owned(),
                    organization_id: ORG_ID.to_owned(),
                    object_id: CONTAINER_ID.to_owned(),
                    epoch,
                    manifest_hash: hex_lower(&[7; 32]),
                    updated_at: NOW_ISO.to_owned(),
                },
            )
            .unwrap();
        }

        let actor = mat.actor(&root);
        let mut held = HeldProjectionCitations::default();
        let result = run_flush(&mut db, &mut http, &mut rng, &mut held, &actor);
        assert_flush_commits_or_rollback(commits, http.commit_count, result);
    }
}

fn assert_flush_commits_or_rollback<T: std::fmt::Debug>(
    expected_commits: usize,
    actual_commits: usize,
    result: Result<T, SyncError>,
) {
    assert_eq!(actual_commits, expected_commits, "{result:?}");
    if expected_commits == 0 {
        assert_refused(
            "rotation",
            result.map(drop),
            KeyingVerificationCode::Rollback,
        );
    }
}

/// Rotates the organization as a shared one, or as the user's personal one.
fn rotate(
    shared: bool,
    db: &mut NativeSqliteConnection,
    http: &mut StatefulPersonalOrgHttp,
    rng: &mut TestRng,
    actor: &PersonalOrgRotationActor<'_>,
) -> Result<(), SyncError> {
    if !shared {
        let mut held = HeldProjectionCitations::default();
        return run_flush(db, http, rng, &mut held, actor).map(drop);
    }
    let clock = FixedClock(NOW_MS);
    let mut client = super::test_admin_client(http, &clock, ALICE, "tok");
    let mut held = HeldProjectionCitations::default();
    let mut ports = RotationPorts {
        storage: db,
        client: &mut client,
        crypto: &PureRustBulkCrypto,
        rng,
        held: &mut held,
    };
    rotate_stale_shared_org_groups(
        &mut ports,
        &mut UnfinishedKeyLook::default(),
        &OrgRotationContext {
            actor,
            organization_id: OrganizationId::new(ORG_ID),
            now_ms: NOW_MS,
            now_iso: NOW_ISO,
        },
    )
    .map(drop)
}

/// The device signed a rotation whose answer it never got. The phone removes it
/// before it asks again.
#[test]
fn a_device_that_was_removed_does_not_resend_a_rotation() {
    for shared in [false, true] {
        let mut rng = TestRng(61);
        let (root, _dir1, mut phone, _dir3, mut db, mut http) =
            setup_with_admin_grants(&mut rng, &[]);
        let mat = build_user_keys_map(&mut db);
        let actor = mat.actor(&root);
        http.commit_failure = Some(503);
        let unanswered = rotate(shared, &mut db, &mut http, &mut rng, &actor).unwrap_err();
        assert!(matches!(
            unanswered, SyncError::HttpStatus(http) if http.status == 503));
        http.commit_failure = None;

        let _ = remove_device(&mut phone, &mut http.chain, &mut rng, &root, &mat.device_id);
        let err = rotate(shared, &mut db, &mut http, &mut rng, &actor).unwrap_err();
        assert!(err.to_string().contains("was removed"), "{err}");
        assert_eq!(http.commit_count, 0);
    }
}

/// The phone removes this device, which has not heard of it.
#[test]
fn a_device_that_was_removed_rotates_nothing() {
    for (removed, commits) in [(false, 2), (true, 0)] {
        let mut rng = TestRng(61);
        let (root, _dir1, mut phone, _dir3, mut db, mut http) =
            setup_with_admin_grants(&mut rng, &[]);
        let mat = build_user_keys_map(&mut db);
        if removed {
            let _ = remove_device(&mut phone, &mut http.chain, &mut rng, &root, &mat.device_id);
        }
        let actor = mat.actor(&root);
        for shared in [false, true] {
            let result = rotate(shared, &mut db, &mut http, &mut rng, &actor);
            assert_eq!(http.commit_count, commits, "{result:?}");
            assert_eq!(result.is_err(), removed);
            if let Err(err) = result {
                assert!(err.to_string().contains("was removed"), "{err}");
            }
        }
    }
}

/// The device keeps the group as it was when it last read it. A lane has read a
/// newer state since, whose removed members the older one still lists.
#[test]
fn a_rotation_does_not_start_from_an_older_group_than_the_one_verified() {
    for (newest_verified, commits) in [(None, 2), (Some(2), 0)] {
        let mut rng = TestRng(61);
        let (root, _dir1, mut db, _dir3, _db3, mut http) = setup_with_admin_grants(&mut rng, &[]);
        let mat = build_user_keys_map(&mut db);
        let actor = mat.actor(&root);
        let mut held = HeldProjectionCitations::default();
        http.commit_failure = Some(403);
        let refused = run_flush(&mut db, &mut http, &mut rng, &mut held, &actor);
        assert!(refused.is_err(), "{refused:?}");
        http.commit_failure = None;

        if let Some(version) = newest_verified {
            let _ = advance_principal_policy_checkpoint(
                &mut db,
                "group",
                ADMIN_GRP,
                ORG_ID,
                version,
                &hex_lower(&[7; 32]),
                NOW_ISO,
            )
            .unwrap();
        }
        let result = run_flush(&mut db, &mut http, &mut rng, &mut held, &actor);
        assert_flush_commits_or_rollback(commits, http.commit_count, result);
    }
}

/// The first state of Admins, as a container names it that was shared with them.
fn first_admins(http: &StatefulPersonalOrgHttp) -> GroupPrincipalPolicyRef {
    let state = &http.admins_entries[0].0;
    let text = |field: &str| state[field].as_str().unwrap().to_owned();
    GroupPrincipalPolicyRef {
        principal_id: ADMIN_GRP.to_owned(),
        version: 1,
        key_epoch: 1,
        state_hash: text("stateHash"),
        key_fingerprint: text("keyFingerprint"),
        encapsulation_public_key_b64: text("encapsulationPublicKey"),
        member_user_ids: vec![ALICE.to_owned()],
        member_identities: tearleads_core::canonical::StringMap::new(),
        historical_heads: Vec::new(),
    }
}

/// Alice removes a device after she deleted a container.
#[test]
fn a_rotation_gives_up_the_grant_of_a_deleted_container() {
    rotate_past_a_deleted_container(false);
}

/// The folder that the container was in has changed since, and the server does not show it.
/// So Alice's device cannot tell whether she is still an admin there, and the grant stays.
/// The server has the container again when she removes another device.
#[test]
fn a_rotation_leaves_out_a_deleted_container_and_reports_one_that_is_back() {
    rotate_past_a_deleted_container(true);
}

struct SharedAdminContainer {
    root: RootKeyMaterial,
    dir1: TempTestDir,
    db: NativeSqliteConnection,
    dir3: TempTestDir,
    db3: NativeSqliteConnection,
    http: StatefulPersonalOrgHttp,
    mat: DeviceActorMaterial,
    alice: UserActor,
    home: Value,
    shared: Value,
}

fn setup_shared_admin_container(
    rng: &mut TestRng,
    share_seed: u64,
    extra_ids: &[&str],
) -> SharedAdminContainer {
    let mut grants = vec![PrincipalGrantEntry {
        container_id: CONTAINER_ID.to_owned(),
        access_level: "admin".to_owned(),
    }];
    grants.extend(extra_ids.iter().map(|id| PrincipalGrantEntry {
        container_id: (*id).to_owned(),
        access_level: "admin".to_owned(),
    }));
    let (root, dir1, mut db, dir3, db3, http) = setup_with_admin_grants(rng, &grants);
    let mut mat = build_user_keys_map(&mut db);
    let alice = container_owner(rng, &mut mat);
    let home = make_root_plan(rng, ORG_ID, HOME_ID, &alice).writer_projection;
    let made = folder_in(rng, &home, CONTAINER_ID, &alice);
    let admins = ContainerShareRecipient::Group {
        policy: &first_admins(&http),
        access_level: "admin",
    };
    let (shared, _) = share_container_to(
        &mut SplitMixRng(share_seed),
        &made,
        &alice,
        &admins,
        NOW_ISO,
    );
    SharedAdminContainer {
        root,
        dir1,
        db,
        dir3,
        db3,
        http,
        mat,
        alice,
        home,
        shared,
    }
}

fn rotate_past_a_deleted_container(is_home_changed: bool) {
    let mut rng = TestRng(61);
    let SharedAdminContainer {
        root,
        dir1: _dir1,
        mut db,
        dir3: _dir3,
        mut db3,
        mut http,
        mat,
        alice,
        home,
        shared,
    } = setup_shared_admin_container(&mut rng, 9, &[]);
    let bob = UserActor::new(&mut rng, ORG_ID, "bob", "bob-device").target;
    let as_reader = ContainerShareRecipient::User {
        target: &bob,
        access_level: "read",
    };
    let (home_now, _) =
        share_container_to(&mut SplitMixRng(11), &home, &alice, &as_reader, NOW_ISO);
    if is_home_changed {
        let newest = &home_now["path"][0];
        let pin = AccessManifestCheckpoint {
            object_kind: "container".to_owned(),
            organization_id: ORG_ID.to_owned(),
            object_id: HOME_ID.to_owned(),
            epoch: newest["state"]["epoch"].as_i64().unwrap(),
            manifest_hash: newest["manifestHash"].as_str().unwrap().to_owned(),
            updated_at: NOW_ISO.to_owned(),
        };
        let _ = advance_access_manifest_checkpoint(&mut db, &pin).unwrap();
    }

    let mut held = HeldProjectionCitations::default();
    // Whoever had the removed device would keep the key of a folder that is still there.
    let rotated = run_flush(&mut db, &mut http, &mut rng, &mut held, &mat.actor(&root));
    let unproven = rotated.unwrap_err().to_string();
    assert!(
        unproven.contains("does not show who deleted it"),
        "{unproven}"
    );
    assert_eq!(http.commit_count, 0);

    let proof = sign_deletion(&mut SplitMixRng(10), &shared, &alice.author);
    http.deletion = proof.clone();
    http.deletion["deletion"]["event"]["event"]["signedAt"] = json!(NOW_ISO);
    let rotated = run_flush(&mut db, &mut http, &mut rng, &mut held, &mat.actor(&root));
    assert!(matches!(rotated, Err(SyncError::Keying(_))), "{rotated:?}");
    assert_eq!(http.commit_count, 0);
    assert_eq!(list_security_incidents(&mut db, 10).unwrap().len(), 1);

    http.deletion = proof;
    let rotated = run_flush(&mut db, &mut http, &mut rng, &mut held, &mat.actor(&root));
    assert_eq!(http.commit_count, 2, "{rotated:?}");
    rotated.unwrap();
    let admins = http.admins_entries.last().unwrap();
    assert_eq!(admins.0["keyEpoch"], 2);
    let kept = is_home_changed.then_some(CONTAINER_ID);
    let grants = admins.2.as_array().unwrap().iter();
    let granted: Vec<_> = grants.map(|grant| &grant["containerId"]).collect();
    assert_eq!(granted, kept.as_slice());
    assert_eq!(list_security_incidents(&mut db, 10).unwrap().len(), 1);
    if !is_home_changed {
        return;
    }

    http.container = rebase_container_writer_projection(&shared, &home_now).unwrap();
    let other = build_user_keys_map(&mut db3).device_id;
    let _ = remove_device(&mut db, &mut http.chain, &mut rng, &root, &other);
    let user_keys = mat.user_keys;
    let mut mat = build_user_keys_map(&mut db);
    for (fingerprint, key) in user_keys.into_sorted_vec() {
        let _ = mat.user_keys.insert(fingerprint, key);
    }
    // The server here does not say which containers it rewrote, so the engine stops
    // once it has committed the first group.
    let rotated = run_flush(&mut db, &mut http, &mut rng, &mut held, &mat.actor(&root));
    assert_eq!(http.commit_count, 3, "{rotated:?}");
    assert_eq!(list_security_incidents(&mut db, 10).unwrap().len(), 2);
}

/// Another device enrolls (and optionally removes this device) while a rotation
/// is about to drop a deleted folder's grant, and signs the deletion proof so
/// pass 1 verifies the newer device chain. When pass 2 signs the policy again
/// without the grant, it reloads the member's newer devices first: committing
/// wrapped to the newer state if still enrolled, or refusing if removed.
#[test]
fn a_rotation_that_signs_again_reloads_a_members_newer_devices() {
    for (remove_self, shared_org) in [(false, false), (true, false), (true, true)] {
        let mut rng = TestRng(77);
        let SharedAdminContainer {
            root,
            dir1: _dir1,
            mut db,
            dir3: _dir3,
            db3: _,
            mut http,
            mat,
            shared,
            ..
        } = setup_shared_admin_container(&mut rng, 19, &[]);
        let (later_chain, dev4_alice, newer_head_hash) = enroll_dev4(
            &http.chain,
            &root,
            &mut rng,
            remove_self.then_some(mat.device_id.as_str()),
        );
        // dev4 signs the deletion proof; pass 1 must fetch `later_chain` to verify it.
        http.deletion = sign_deletion(&mut SplitMixRng(20), &shared, &dev4_alice.author);
        http.next_chain = Some(later_chain);

        let actor = mat.actor(&root);
        let outcome = rotate(shared_org, &mut db, &mut http, &mut rng, &actor);
        if remove_self {
            assert!(
                matches!(outcome, Err(SyncError::OwnDevice(_))),
                "shared={shared_org}: {outcome:?}"
            );
            assert_eq!(http.commit_count, 0);
        } else {
            outcome.unwrap();
            assert_eq!(http.commit_count, 2);
            let latest_admins = http.admins_entries.last().unwrap();
            assert_eq!(latest_admins.2, json!([]));
            assert_eq!(
                latest_admins.4[0]["userDeviceStateHash"],
                json!(newer_head_hash)
            );
        }
    }
}

/// Pass 1 verifies a newer device chain via a deleted folder whose grant must stay
/// (its parent changed and is unreadable), so `plan_rekeys_for_ids` for a live root
/// folder fails with `RecipientBehind`. The rotation refreshes Alice's devices and
/// commits wrapped to the newer state instead of aborting.
#[test]
fn a_rotation_refreshes_a_behind_recipient_before_rekeying_live_folders() {
    let mut rng = TestRng(83);
    let SharedAdminContainer {
        root,
        dir1: _dir1,
        mut db,
        dir3: _dir3,
        db3: _,
        mut http,
        mat,
        alice,
        shared,
        ..
    } = setup_shared_admin_container(&mut rng, 21, &[LIVE_ID]);
    let admins = ContainerShareRecipient::Group {
        policy: &first_admins(&http),
        access_level: "admin",
    };
    let live_root = make_root_plan(&mut rng, ORG_ID, LIVE_ID, &alice).writer_projection;
    let (live_shared, _) =
        share_container_to(&mut SplitMixRng(22), &live_root, &alice, &admins, NOW_ISO);
    // Advance `HOME_ID` locally so the deleted folder's grant is kept (`without_grant` empty).
    let _ = advance_access_manifest_checkpoint(
        &mut db,
        &AccessManifestCheckpoint {
            object_kind: "container".to_owned(),
            organization_id: ORG_ID.to_owned(),
            object_id: HOME_ID.to_owned(),
            epoch: 2,
            manifest_hash: hex_lower(&[9; 32]),
            updated_at: NOW_ISO.to_owned(),
        },
    )
    .unwrap();
    let (later_chain, dev4_alice, newer_head_hash) =
        enroll_dev4(&http.chain, &root, &mut rng, None);
    http.container = live_shared;
    http.deletion = sign_deletion(&mut SplitMixRng(23), &shared, &dev4_alice.author);
    http.next_chain = Some(later_chain);

    let mut held = HeldProjectionCitations::default();
    let outcome = run_flush(&mut db, &mut http, &mut rng, &mut held, &mat.actor(&root));
    // Mock server returns empty containerMutations acks after accepting the Admins commit.
    assert_eq!(http.commit_count, 1, "{outcome:?}");
    let ack_err = outcome.unwrap_err().to_string();
    assert!(
        ack_err.contains("mismatched containerMutations ack count"),
        "{ack_err}"
    );
    let latest_admins = http.admins_entries.last().unwrap();
    assert_eq!(
        latest_admins.4[0]["userDeviceStateHash"],
        json!(newer_head_hash)
    );
}
