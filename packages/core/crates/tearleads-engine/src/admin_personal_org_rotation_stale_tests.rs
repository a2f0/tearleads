//! A rotation of the personal organization's keys gives every container that the
//! group may open a new key. It must not do that from an older state of one.
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use tearleads_client::repos::checkpoints::{
    AccessManifestCheckpoint, advance_access_manifest_checkpoint,
    advance_principal_policy_checkpoint,
};
use tearleads_core::keying::KeyingVerificationCode;

use crate::admin::policy_types::PrincipalGrantEntry;
use crate::admin_personal_org_rotation_fixtures::{ADMIN_GRP, ALICE, NOW_ISO, ORG_ID};
use crate::admin_personal_org_rotation_tests::{
    build_user_keys_map, run_flush, setup_with_admin_grants,
};
use crate::sync::hex_lower;
use crate::sync::projections_wire::HeldProjectionCitations;
use crate::sync_container_stale_projection_helpers::assert_refused;
use crate::sync_container_test_helpers::{UserActor, make_root_plan};
use crate::test_support::TestRng;

const CONTAINER_ID: &str = "55555555-5555-4555-8555-555555555555";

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

        // Alice's device made the container, and she holds a grant to it.
        let mut alice = UserActor::new(&mut rng, ORG_ID, ALICE, &mat.signer_device_id);
        alice
            .author
            .signer_public_key
            .clone_from(&mat.signing_public_key);
        alice
            .author
            .signer_secret_key
            .clone_from(&mat.signing_secret_key);
        let _ = mat
            .user_keys
            .insert(alice.target.key_fingerprint.clone(), alice.kem_sk.clone());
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
        assert_eq!(http.commit_count, commits, "{result:?}");
        if commits == 0 {
            assert_refused(
                "rotation",
                result.map(drop),
                KeyingVerificationCode::Rollback,
            );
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
        assert_eq!(http.commit_count, commits, "{result:?}");
        if commits == 0 {
            assert_refused(
                "rotation",
                result.map(drop),
                KeyingVerificationCode::Rollback,
            );
        }
    }
}
