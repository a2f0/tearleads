//! Integration tests for pre-committed device enrollment and pending rotation
//! restoration helpers (`tearleads_client::repos::device_enrollments`).

#![allow(clippy::unwrap_used, clippy::expect_used)]

use tearleads_client::repos::RepoError;
use tearleads_client::repos::device_enrollments::{
    DeviceEnrollmentStatus, PendingPersonalOrgRotation, get_user_device_enrollment,
    mark_pending_personal_org_rotation, read_pending_personal_org_rotation,
    restore_pending_personal_org_rotation, restore_precommitted_user_device_enrollment,
    save_user_device_enrollment,
};

use super::repo_org_tests::sample_enrollment;
use crate::test_support::open_db;

const DOMAIN: &str = "https://api.tearleads.com";

#[test]
fn restore_precommitted_deletes_matching_pending_and_ignores_enrolled_or_other_device() {
    let mut db = open_db();
    let pending = sample_enrollment("dev-pending", DeviceEnrollmentStatus::Pending, 0, "");
    let _ = save_user_device_enrollment(&mut db, &pending, false).unwrap();

    // Mismatched device id leaves the row untouched.
    assert!(
        !restore_precommitted_user_device_enrollment(
            &mut db,
            DOMAIN,
            "user-1",
            "dev-other",
            None,
            false,
        )
        .unwrap()
    );
    assert!(
        get_user_device_enrollment(&mut db, DOMAIN, "user-1")
            .unwrap()
            .is_some()
    );

    // Matching pending row with prior=None deletes it.
    assert!(
        restore_precommitted_user_device_enrollment(
            &mut db,
            DOMAIN,
            "user-1",
            "dev-pending",
            None,
            false,
        )
        .unwrap()
    );
    assert_eq!(
        get_user_device_enrollment(&mut db, DOMAIN, "user-1").unwrap(),
        None
    );

    // An enrolled row is never deleted or overwritten by precommit restore.
    let enrolled = sample_enrollment("dev-live", DeviceEnrollmentStatus::Enrolled, 2, "hash-2");
    let saved = save_user_device_enrollment(&mut db, &enrolled, false).unwrap();
    assert!(
        !restore_precommitted_user_device_enrollment(
            &mut db, DOMAIN, "user-1", "dev-live", None, false
        )
        .unwrap()
    );
    assert_eq!(
        get_user_device_enrollment(&mut db, DOMAIN, "user-1").unwrap(),
        Some(saved)
    );
}

#[test]
fn restore_precommitted_restores_prior_removed_scrubbed_and_prior_enrolled_and_rotation_marker() {
    let mut db = open_db();

    // Prior Removed row (scrubbed) restored cleanly even if passed with non-empty fields.
    let pending = sample_enrollment("dev-new", DeviceEnrollmentStatus::Pending, 2, "hash-2");
    let _ = save_user_device_enrollment(&mut db, &pending, false).unwrap();
    let prior_removed = sample_enrollment("dev-old", DeviceEnrollmentStatus::Removed, 2, "hash-2");
    assert!(
        restore_precommitted_user_device_enrollment(
            &mut db,
            DOMAIN,
            "user-1",
            "dev-new",
            Some(&prior_removed),
            false,
        )
        .unwrap()
    );
    let restored = get_user_device_enrollment(&mut db, DOMAIN, "user-1")
        .unwrap()
        .unwrap();
    assert_eq!(restored.status, DeviceEnrollmentStatus::Removed);
    assert_eq!(restored.device_id, "dev-old");
    assert_eq!(restored.signing_private_key, "");
    assert_eq!(restored.encapsulation_secret_key, "");
    assert_eq!(restored.key_epoch_secrets, "[]");

    // Prior Enrolled row restored cleanly over a pending candidate.
    let pending2 = sample_enrollment("dev-cand", DeviceEnrollmentStatus::Pending, 3, "hash-3");
    let _ = save_user_device_enrollment(&mut db, &pending2, true).unwrap();
    let prior_enrolled =
        sample_enrollment("dev-live", DeviceEnrollmentStatus::Enrolled, 3, "hash-3");
    assert!(
        restore_precommitted_user_device_enrollment(
            &mut db,
            DOMAIN,
            "user-1",
            "dev-cand",
            Some(&prior_enrolled),
            false,
        )
        .unwrap()
    );
    assert_eq!(
        get_user_device_enrollment(&mut db, DOMAIN, "user-1").unwrap(),
        Some(prior_enrolled)
    );

    // Rotation marker restore handles both Some(prior) and None.
    mark_pending_personal_org_rotation(&mut db, DOMAIN, "user-1", 4, "t2").unwrap();
    let prior_marker = PendingPersonalOrgRotation {
        target_key_epoch: 2,
        updated_at: "t1".to_owned(),
    };
    restore_pending_personal_org_rotation(&mut db, DOMAIN, "user-1", Some(&prior_marker)).unwrap();
    assert_eq!(
        read_pending_personal_org_rotation(&mut db, DOMAIN, "user-1").unwrap(),
        Some(prior_marker)
    );
    restore_pending_personal_org_rotation(&mut db, DOMAIN, "user-1", None).unwrap();
    assert_eq!(
        read_pending_personal_org_rotation(&mut db, DOMAIN, "user-1").unwrap(),
        None
    );

    // Invalid prior chain_version invariants are refused before writing.
    let mut db2 = open_db();
    let pending3 = sample_enrollment("dev-check", DeviceEnrollmentStatus::Pending, 4, "hash-4");
    let _ = save_user_device_enrollment(&mut db2, &pending3, false).unwrap();
    let bad_neg = sample_enrollment("dev-bad", DeviceEnrollmentStatus::Pending, -1, "");
    assert!(matches!(
        restore_precommitted_user_device_enrollment(
            &mut db2,
            DOMAIN,
            "user-1",
            "dev-check",
            Some(&bad_neg),
            false,
        ),
        Err(RepoError::InvalidInput(_))
    ));
    let bad_enrolled = sample_enrollment("dev-bad", DeviceEnrollmentStatus::Enrolled, 0, "");
    assert!(matches!(
        restore_precommitted_user_device_enrollment(
            &mut db2,
            DOMAIN,
            "user-1",
            "dev-check",
            Some(&bad_enrolled),
            false,
        ),
        Err(RepoError::InvalidInput(_))
    ));
}

/// Only the caller that has marked the device itself gets its row back.
#[test]
fn restore_precommitted_replaces_a_removed_row_only_after_a_found_removal() {
    let mut db = open_db();
    let prior = sample_enrollment("dev-late", DeviceEnrollmentStatus::Pending, 1, "hash-1");
    let _ = save_user_device_enrollment(&mut db, &prior, false).unwrap();
    let mut removed = prior.clone();
    removed.mark_removed("t2");
    let removed = save_user_device_enrollment(&mut db, &removed, false).unwrap();
    for (found_removal, expected) in [(false, &removed), (true, &prior)] {
        let restored = restore_precommitted_user_device_enrollment(
            &mut db,
            DOMAIN,
            "user-1",
            "dev-late",
            Some(&prior),
            found_removal,
        );
        assert_eq!(restored.unwrap(), found_removal);
        let stored = get_user_device_enrollment(&mut db, DOMAIN, "user-1").unwrap();
        assert_eq!(stored.as_ref(), Some(expected));
    }
}
