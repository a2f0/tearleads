#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use tearleads_client::ports::StringSet;
use tearleads_client::ports::{SqlQuery, StoragePort};
use tearleads_client::repos::RepoError;
use tearleads_client::repos::device_enrollments::{
    DeviceEnrollmentStatus, UserDeviceEnrollment, clear_pending_personal_org_rotation,
    get_pending_personal_org_rotation, get_user_device_enrollment,
    mark_pending_personal_org_rotation, save_user_device_enrollment,
};
use tearleads_client::repos::org_ops::{
    ORGANIZATION_DATA_USAGE_PROJECTION_VERSION, OrganizationDataUsageSnapshot,
    OrganizationProvisioningAttempt, delete_matching_org_resume_resets,
    delete_ordinary_org_provisioning_attempt_by_organization_id, delete_org_provisioning_attempt,
    get_org_provisioning_attempt, get_org_provisioning_attempt_by_organization_id,
    load_or_save_org_provisioning_attempt, load_org_data_usage_snapshot,
    purge_org_data_usage_snapshots, read_org_sync_pause_state, save_org_data_usage_snapshot,
    upsert_org_provisioning_attempt, write_org_sync_pause_change,
};
use tearleads_client::repos::org_read_model::{
    OrgPresentationProjection, has_org_presentation_denial, record_org_presentation_denials,
};
use tearleads_client::schema::ensure_full_database_schema;

use crate::NativeSqliteConnection;

pub(super) fn open_db() -> NativeSqliteConnection {
    let mut conn = NativeSqliteConnection::open_memory().unwrap();
    ensure_full_database_schema(&mut conn, 1_765_000_000_000).unwrap();
    conn
}

pub(super) fn sample_enrollment(
    device_id: &str,
    status: DeviceEnrollmentStatus,
    chain_version: i64,
    chain_state_hash: &str,
) -> UserDeviceEnrollment {
    UserDeviceEnrollment {
        identity_trust_domain: "https://api.tearleads.com".to_owned(),
        user_id: "user-1".to_owned(),
        status,
        device_id: device_id.to_owned(),
        signing_public_key: "sig-pub".to_owned(),
        signing_private_key: "sig-priv".to_owned(),
        encapsulation_public_key: "enc-pub".to_owned(),
        encapsulation_secret_key: "enc-sec".to_owned(),
        key_epoch_secrets: r#"["s1"]"#.to_owned(),
        chain_version,
        chain_state_hash: chain_state_hash.to_owned(),
        updated_at: "2026-04-01T00:00:00Z".to_owned(),
    }
}

/// The removed row has no state either, but the next one would pass for the first
/// enrollment of this install without one.
#[test]
fn an_enrollment_after_a_removal_names_a_state() {
    let mut db = open_db();
    let row = |id, status, version| sample_enrollment(id, status, version, "");
    for status in [
        DeviceEnrollmentStatus::Pending,
        DeviceEnrollmentStatus::Removed,
    ] {
        let _ = save_user_device_enrollment(&mut db, &row("dev-1", status, 0), false).unwrap();
    }
    let mut next = row("dev-2", DeviceEnrollmentStatus::Pending, 0);
    assert!(matches!(
        save_user_device_enrollment(&mut db, &next, true),
        Err(RepoError::Conflict(_))
    ));
    next.chain_version = 1;
    assert!(save_user_device_enrollment(&mut db, &next, true).is_ok());
}

#[test]
fn device_enrollment_lifecycle_scrubbing_and_personal_org_rotations() {
    let mut db = open_db();
    let domain = "https://api.tearleads.com";

    let err = save_user_device_enrollment(
        &mut db,
        &sample_enrollment("dev-1", DeviceEnrollmentStatus::Removed, 1, "h1"),
        false,
    )
    .unwrap_err();
    assert!(matches!(err, RepoError::Conflict(_)));

    let _ = save_user_device_enrollment(
        &mut db,
        &sample_enrollment("dev-1", DeviceEnrollmentStatus::Pending, 0, ""),
        false,
    )
    .unwrap();
    let _ = save_user_device_enrollment(
        &mut db,
        &sample_enrollment("dev-1", DeviceEnrollmentStatus::Enrolled, 2, "hash-2"),
        false,
    )
    .unwrap();

    assert!(matches!(
        save_user_device_enrollment(
            &mut db,
            &sample_enrollment("dev-1", DeviceEnrollmentStatus::Enrolled, 1, "hash-1"),
            false,
        ),
        Err(RepoError::RollbackDetected {
            stored_version: 2,
            candidate_version: 1,
            ..
        })
    ));
    assert!(matches!(
        save_user_device_enrollment(
            &mut db,
            &sample_enrollment("dev-1", DeviceEnrollmentStatus::Enrolled, 2, "hash-fork"),
            false,
        ),
        Err(RepoError::EquivocationDetected { .. })
    ));

    let removed = save_user_device_enrollment(
        &mut db,
        &sample_enrollment("dev-1", DeviceEnrollmentStatus::Removed, 99, "ignored"),
        false,
    )
    .unwrap();
    assert_eq!(removed.status, DeviceEnrollmentStatus::Removed);
    assert_eq!(removed.signing_private_key, "");
    assert_eq!(removed.encapsulation_secret_key, "");
    assert_eq!(removed.key_epoch_secrets, "[]");
    assert_eq!(removed.chain_version, 2);
    assert_eq!(removed.chain_state_hash, "hash-2");

    // Repeating removal on an already-Removed row returns Conflict; Pending -> Removed succeeds.
    assert!(matches!(
        save_user_device_enrollment(
            &mut db,
            &sample_enrollment("dev-1", DeviceEnrollmentStatus::Removed, 2, "hash-2"),
            false,
        ),
        Err(RepoError::Conflict(_))
    ));
    let mut pending_other = sample_enrollment("dev-p", DeviceEnrollmentStatus::Pending, 0, "");
    pending_other.user_id = "user-pending".to_owned();
    let _ = save_user_device_enrollment(&mut db, &pending_other, false).unwrap();
    let removed_pending = save_user_device_enrollment(
        &mut db,
        &UserDeviceEnrollment {
            status: DeviceEnrollmentStatus::Removed,
            ..pending_other
        },
        false,
    )
    .unwrap();
    assert_eq!(removed_pending.status, DeviceEnrollmentStatus::Removed);
    assert_eq!(removed_pending.signing_private_key, "");

    assert!(matches!(
        save_user_device_enrollment(
            &mut db,
            &sample_enrollment("dev-2", DeviceEnrollmentStatus::Enrolled, 2, "hash-2"),
            true,
        ),
        Err(RepoError::Conflict(_))
    ));
    let recovered = save_user_device_enrollment(
        &mut db,
        &sample_enrollment("dev-2", DeviceEnrollmentStatus::Enrolled, 3, "hash-3"),
        true,
    )
    .unwrap();
    assert_eq!(recovered.device_id, "dev-2");
    assert_eq!(
        get_user_device_enrollment(&mut db, domain, "user-1")
            .unwrap()
            .unwrap()
            .chain_version,
        3
    );
}

#[test]
fn pending_personal_org_rotations_keep_max_and_clear_conditionally() {
    let mut db = open_db();
    let domain = "https://api.tearleads.com";
    mark_pending_personal_org_rotation(&mut db, domain, "user-1", 4, "t1").unwrap();
    mark_pending_personal_org_rotation(&mut db, domain, "user-1", 2, "t2").unwrap();
    assert_eq!(
        get_pending_personal_org_rotation(&mut db, domain, "user-1").unwrap(),
        Some(4)
    );
    assert!(!clear_pending_personal_org_rotation(&mut db, domain, "user-1", 3).unwrap());
    assert!(clear_pending_personal_org_rotation(&mut db, domain, "user-1", 4).unwrap());
    assert_eq!(
        get_pending_personal_org_rotation(&mut db, domain, "user-1").unwrap(),
        None
    );
}

#[test]
fn org_provisioning_pauses_and_data_usage_snapshots() {
    let mut db = open_db();
    let attempt = sample_provisioning_attempt(
        "org-old",
        "user-1",
        "org-new",
        "root-1",
        r#"{"ok":true}"#,
        Some("intent-a"),
    );
    let saved = load_or_save_org_provisioning_attempt(&mut db, &attempt).unwrap();
    assert_eq!(saved, attempt);

    let dup = OrganizationProvisioningAttempt {
        replaced_organization_id: "org-other".to_owned(),
        organization_id: "org-other-new".to_owned(),
        ..attempt.clone()
    };
    assert_eq!(
        load_or_save_org_provisioning_attempt(&mut db, &dup).unwrap(),
        attempt
    );
    // Primary-key conflict with a different creation_intent or user_id returns Conflict (never leaks).
    let pk_diff_intent = OrganizationProvisioningAttempt {
        creation_intent: Some("intent-b".to_owned()),
        ..attempt.clone()
    };
    assert!(matches!(
        load_or_save_org_provisioning_attempt(&mut db, &pk_diff_intent),
        Err(RepoError::Conflict(_))
    ));
    let pk_other_user = OrganizationProvisioningAttempt {
        user_id: "user-2".to_owned(),
        creation_intent: None,
        ..attempt
    };
    assert!(matches!(
        load_or_save_org_provisioning_attempt(&mut db, &pk_other_user),
        Err(RepoError::Conflict(_))
    ));
    assert!(
        get_org_provisioning_attempt(&mut db, "org-old")
            .unwrap()
            .is_some()
    );
    assert!(!delete_org_provisioning_attempt(&mut db, "org-old", "user-1", Some("wrong")).unwrap());
    assert!(
        delete_org_provisioning_attempt(&mut db, "org-old", "user-1", Some("org-new")).unwrap()
    );

    let paused: StringSet = ["org-a".to_owned(), "org-b".to_owned()].into();
    write_org_sync_pause_change(
        &mut db,
        &paused,
        &[],
        &[("org-c".to_owned(), "nonce-1".to_owned())],
    )
    .unwrap();
    let state = read_org_sync_pause_state(&mut db).unwrap();
    assert_eq!(state.paused, paused);
    assert_eq!(
        state.resume_resets.get("org-c").map(String::as_str),
        Some("nonce-1")
    );

    assert_eq!(
        delete_matching_org_resume_resets(&mut db, &[("org-c".to_owned(), "wrong".to_owned())])
            .unwrap(),
        0
    );
    assert_eq!(
        delete_matching_org_resume_resets(&mut db, &[("org-c".to_owned(), "nonce-1".to_owned())])
            .unwrap(),
        1
    );
}

pub(crate) fn sample_provisioning_attempt(
    key: &str,
    user_id: &str,
    org_id: &str,
    root_id: &str,
    artifacts: &str,
    intent: Option<&str>,
) -> OrganizationProvisioningAttempt {
    OrganizationProvisioningAttempt {
        replaced_organization_id: key.to_owned(),
        user_id: user_id.to_owned(),
        organization_id: org_id.to_owned(),
        root_container_id: root_id.to_owned(),
        identity_bundle_format: 1,
        serialized_artifacts: artifacts.to_owned(),
        creation_intent: intent.map(str::to_owned),
        created_at: "2026-04-01T00:00:00Z".to_owned(),
    }
}

fn u1_attempt(key: &str, org: &str, intent: Option<&str>) -> OrganizationProvisioningAttempt {
    sample_provisioning_attempt(key, "user-1", org, "root-1", r#"{"e":1}"#, intent)
}

#[test]
fn org_provisioning_attempt_upsert_and_ordinary_cleanup() {
    let mut db = open_db();
    let v1 = u1_attempt("org-v1", "org-v1", Some("intent-a"));
    assert_eq!(upsert_org_provisioning_attempt(&mut db, &v1).unwrap(), None);
    assert_eq!(
        get_org_provisioning_attempt_by_organization_id(&mut db, "user-1", "org-v1").unwrap(),
        Some(v1.clone())
    );
    let v2 = u1_attempt("org-v2", "org-v2", Some("intent-a"));
    assert_eq!(
        upsert_org_provisioning_attempt(&mut db, &v2).unwrap(),
        Some(v1)
    );
    assert!(
        get_org_provisioning_attempt_by_organization_id(&mut db, "user-1", "org-v1")
            .unwrap()
            .is_none()
    );
    assert_eq!(
        get_org_provisioning_attempt_by_organization_id(&mut db, "user-1", "org-v2").unwrap(),
        Some(v2)
    );
    assert!(
        !delete_ordinary_org_provisioning_attempt_by_organization_id(&mut db, "user-2", "org-v2")
            .unwrap()
    );
    assert!(
        delete_ordinary_org_provisioning_attempt_by_organization_id(&mut db, "user-1", "org-v2")
            .unwrap()
    );
    assert!(
        get_org_provisioning_attempt_by_organization_id(&mut db, "user-1", "org-v2")
            .unwrap()
            .is_none()
    );
}

#[test]
fn org_provisioning_attempt_upsert_preserves_replacement_and_guards_cross_user() {
    let mut db = open_db();
    let rep = u1_attempt("org-purged", "org-rep-1", None);
    assert_eq!(
        upsert_org_provisioning_attempt(&mut db, &rep).unwrap(),
        None
    );
    assert!(
        !delete_ordinary_org_provisioning_attempt_by_organization_id(
            &mut db,
            "user-1",
            "org-rep-1"
        )
        .unwrap()
    );
    assert!(
        get_org_provisioning_attempt(&mut db, "org-purged")
            .unwrap()
            .is_some()
    );
    let rep_v2 = u1_attempt("org-purged", "org-rep-2", None);
    assert_eq!(
        upsert_org_provisioning_attempt(&mut db, &rep_v2).unwrap(),
        Some(rep)
    );
    assert_eq!(
        get_org_provisioning_attempt(&mut db, "org-purged").unwrap(),
        Some(rep_v2)
    );
    let mut hijack = u1_attempt("org-purged", "org-hijack", None);
    hijack.user_id = "user-2".to_owned();
    assert!(upsert_org_provisioning_attempt(&mut db, &hijack).is_err());
    assert!(
        delete_org_provisioning_attempt(&mut db, "org-purged", "user-1", Some("org-rep-2"))
            .unwrap()
    );
}

#[test]
fn org_provisioning_attempt_upsert_rejects_ambiguous_dual_match() {
    let mut db = open_db();
    let row_a = u1_attempt("org-a", "org-a", Some("intent-a"));
    let row_b = u1_attempt("org-purged-b", "org-b", None);
    assert_eq!(
        upsert_org_provisioning_attempt(&mut db, &row_a).unwrap(),
        None
    );
    assert_eq!(
        upsert_org_provisioning_attempt(&mut db, &row_b).unwrap(),
        None
    );

    let dual = u1_attempt("org-purged-b", "org-new", Some("intent-a"));
    assert!(matches!(
        upsert_org_provisioning_attempt(&mut db, &dual),
        Err(RepoError::Conflict(_))
    ));
    assert_eq!(
        get_org_provisioning_attempt(&mut db, "org-a").unwrap(),
        Some(row_a.clone())
    );
    assert_eq!(
        get_org_provisioning_attempt(&mut db, "org-purged-b").unwrap(),
        Some(row_b)
    );
    let mut updated_a = row_a.clone();
    updated_a.serialized_artifacts = r#"{"a":2}"#.to_owned();
    assert_eq!(
        upsert_org_provisioning_attempt(&mut db, &updated_a).unwrap(),
        Some(row_a)
    );
}

#[test]
fn org_data_usage_snapshots_clear_denials_and_self_heal() {
    let mut db = open_db();
    record_org_presentation_denials(
        &mut db,
        "org-a",
        "user-1",
        &[OrgPresentationProjection::Usage],
        "2026-04-01T00:00:00Z",
    )
    .unwrap();
    assert!(
        has_org_presentation_denial(&mut db, "org-a", "user-1", OrgPresentationProjection::Usage)
            .unwrap()
    );
    let snap = OrganizationDataUsageSnapshot {
        organization_id: "org-a".to_owned(),
        requester_user_id: "user-1".to_owned(),
        projection_version: ORGANIZATION_DATA_USAGE_PROJECTION_VERSION,
        blob_count: 3,
        blob_byte_length: 300,
        document_byte_length: 100,
        document_count: 2,
        document_update_count: 5,
        total_byte_length: 400,
        category_breakdown_json: "[]".to_owned(),
        refreshed_at: "2026-04-01T00:01:00Z".to_owned(),
    };
    save_org_data_usage_snapshot(&mut db, &snap).unwrap();
    assert!(
        !has_org_presentation_denial(&mut db, "org-a", "user-1", OrgPresentationProjection::Usage)
            .unwrap()
    );
    assert_eq!(
        load_org_data_usage_snapshot(&mut db, "org-a", "user-1").unwrap(),
        Some(snap.clone())
    );
    let _ = db
        .exec(&SqlQuery {
            sql: r#"UPDATE "organization_data_usage_snapshots" SET projection_version = 999"#
                .to_owned(),
            bindings: Vec::new(),
        })
        .unwrap();
    assert_eq!(
        load_org_data_usage_snapshot(&mut db, "org-a", "user-1").unwrap(),
        None
    );
    // Malformed column type (TEXT in integer column) also self-heals cleanly.
    save_org_data_usage_snapshot(&mut db, &snap).unwrap();
    let _ = db
        .exec(&SqlQuery {
            sql: r#"UPDATE "organization_data_usage_snapshots" SET blob_count = 'corrupt'"#
                .to_owned(),
            bindings: Vec::new(),
        })
        .unwrap();
    assert_eq!(
        load_org_data_usage_snapshot(&mut db, "org-a", "user-1").unwrap(),
        None
    );
    assert_eq!(
        purge_org_data_usage_snapshots(&mut db, "org-a", None).unwrap(),
        0
    );
}
