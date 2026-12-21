#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use tearleads_client::backup::anchors_terminal::validate_security_incident_identity;
use tearleads_client::backup::table::{BackupRow, BackupSqlValue};
use tearleads_client::ports::{SqlQuery, SqlValue, StoragePort};
use tearleads_client::repos::RepoError;
use tearleads_client::repos::checkpoints::{
    AccessManifestCheckpoint, DocumentPurgeCheckpoint, PrincipalPolicyPin,
    advance_access_manifest_checkpoint, advance_principal_policy_checkpoint,
    get_principal_policy_checkpoint, pin_principal_policy_owner, record_document_purge_checkpoint,
};
use tearleads_client::repos::identity_pins::{
    IdentityPinProvenance, TrustedUserIdentityPin, UserDeviceChainCheckpoint,
    advance_user_device_chain_checkpoint, upsert_trusted_user_identity_pin,
};
use tearleads_client::repos::incidents::{
    MAX_SECURITY_INCIDENTS_PER_DOMAIN, SecurityIncidentWrite, append_security_incident,
    derive_security_incident_id, serialize_canonical_evidence_hashes,
};
use tearleads_client::repos::org_anchors::{
    OrganizationFounderPin, is_principal_grant_retired, pin_organization_founder,
    record_principal_grant_retirement,
};
use tearleads_client::schema::ensure_full_database_schema;

use crate::NativeSqliteConnection;

fn open_migrated_db() -> NativeSqliteConnection {
    let mut conn = NativeSqliteConnection::open_memory().unwrap();
    ensure_full_database_schema(&mut conn, 1_765_000_000_000).unwrap();
    conn
}

#[test]
fn checkpoint_repositories_enforce_monotonicity_equivocation_and_org_ownership() {
    let mut conn = open_migrated_db();

    let cp1 = AccessManifestCheckpoint {
        object_kind: "container".to_owned(),
        organization_id: "org-1".to_owned(),
        object_id: "ctr-1".to_owned(),
        epoch: 2,
        manifest_hash: "h2".to_owned(),
        updated_at: "2026-01-01T00:00:00Z".to_owned(),
    };
    assert_eq!(
        advance_access_manifest_checkpoint(&mut conn, &cp1).unwrap(),
        cp1
    );
    assert_eq!(
        advance_access_manifest_checkpoint(&mut conn, &cp1).unwrap(),
        cp1
    );

    let rollback = AccessManifestCheckpoint {
        epoch: 1,
        manifest_hash: "h1".to_owned(),
        ..cp1.clone()
    };
    assert!(matches!(
        advance_access_manifest_checkpoint(&mut conn, &rollback),
        Err(RepoError::RollbackDetected {
            stored_version: 2,
            candidate_version: 1,
            ..
        })
    ));

    let equiv = AccessManifestCheckpoint {
        manifest_hash: "h2-evil".to_owned(),
        ..cp1.clone()
    };
    assert!(matches!(
        advance_access_manifest_checkpoint(&mut conn, &equiv),
        Err(RepoError::EquivocationDetected { .. })
    ));

    let cp3 = AccessManifestCheckpoint {
        epoch: 3,
        manifest_hash: "h3".to_owned(),
        ..cp1
    };
    assert_eq!(
        advance_access_manifest_checkpoint(&mut conn, &cp3)
            .unwrap()
            .epoch,
        3
    );

    let purge = DocumentPurgeCheckpoint {
        document_id: "doc-purged".to_owned(),
        organization_id: "org-1".to_owned(),
        document_manifest_hash: "mh".to_owned(),
        purge_event_hash: "ph".to_owned(),
        updated_at: "2026-01-01T00:00:00Z".to_owned(),
    };
    record_document_purge_checkpoint(&mut conn, &purge).unwrap();
    let repeat = DocumentPurgeCheckpoint {
        updated_at: "2026-02-01T00:00:00Z".to_owned(),
        ..purge.clone()
    };
    assert_eq!(
        record_document_purge_checkpoint(&mut conn, &repeat)
            .unwrap()
            .updated_at,
        purge.updated_at
    );
    let evil_purge = DocumentPurgeCheckpoint {
        purge_event_hash: "ph-2".to_owned(),
        ..purge
    };
    assert!(matches!(
        record_document_purge_checkpoint(&mut conn, &evil_purge),
        Err(RepoError::EquivocationDetected { .. })
    ));
}

#[test]
fn principal_policy_checkpoints_enforce_org_ownership_and_monotonic_version() {
    let mut conn = open_migrated_db();
    let pinned = advance_principal_policy_checkpoint(
        &mut conn,
        "group",
        "g-1",
        "org-1",
        4,
        "sh4",
        "2026-01-01",
    )
    .unwrap();
    assert_eq!(
        pinned.pin,
        PrincipalPolicyPin::Pinned {
            version: 4,
            state_hash: "sh4".to_owned(),
            updated_at: "2026-01-01".to_owned(),
        }
    );
    assert!(matches!(
        advance_principal_policy_checkpoint(
            &mut conn,
            "group",
            "g-1",
            "org-2",
            5,
            "sh5",
            "2026-01-02"
        ),
        Err(RepoError::OwnershipMismatch { .. })
    ));
    assert!(matches!(
        advance_principal_policy_checkpoint(
            &mut conn,
            "group",
            "g-1",
            "org-1",
            3,
            "sh3",
            "2026-01-02"
        ),
        Err(RepoError::RollbackDetected { .. })
    ));
    assert!(matches!(
        advance_principal_policy_checkpoint(
            &mut conn,
            "group",
            "g-1",
            "org-1",
            4,
            "sh4-evil",
            "2026-01-02"
        ),
        Err(RepoError::EquivocationDetected { .. })
    ));
}

#[test]
fn principal_policy_owner_only_promotion_and_corrupt_row_guard() {
    let mut conn = open_migrated_db();
    let owner_only = pin_principal_policy_owner(&mut conn, "group", "g-own", "org-1").unwrap();
    assert_eq!(owner_only.pin, PrincipalPolicyPin::OwnerOnly);
    assert!(matches!(
        advance_principal_policy_checkpoint(
            &mut conn,
            "group",
            "g-own",
            "org-2",
            1,
            "sh1",
            "2026-01-01"
        ),
        Err(RepoError::OwnershipMismatch { .. })
    ));
    let promoted = advance_principal_policy_checkpoint(
        &mut conn,
        "group",
        "g-own",
        "org-1",
        1,
        "sh1",
        "2026-01-01",
    )
    .unwrap();
    assert_eq!(promoted.organization_id, "org-1");
    assert_eq!(
        promoted.pin,
        PrincipalPolicyPin::Pinned {
            version: 1,
            state_hash: "sh1".to_owned(),
            updated_at: "2026-01-01".to_owned(),
        }
    );

    // A partially populated pin row (version set, state_hash/updated_at NULL)
    // must surface `CorruptRow` instead of silently downgrading to OwnerOnly.
    conn.exec(&SqlQuery {
        sql: r#"INSERT INTO "principal_policy_checkpoints"
                (principal_type, principal_id, organization_id, version,
                 state_hash, updated_at)
                VALUES ('group', 'g-corrupt', 'org-1', 7, NULL, NULL)"#
            .to_owned(),
        bindings: Vec::new(),
    })
    .unwrap();
    assert!(matches!(
        get_principal_policy_checkpoint(&mut conn, "group", "g-corrupt"),
        Err(RepoError::CorruptRow {
            table: "principal_policy_checkpoints",
            ..
        })
    ));
}

#[test]
fn identity_pins_device_chains_founders_retirements_and_incidents_enforce_anchors() {
    let mut conn = open_migrated_db();

    let pin = TrustedUserIdentityPin {
        identity_trust_domain: "https://api.tearleads.test".to_owned(),
        user_id: "alice".to_owned(),
        format_version: 1,
        signing_suite: "ML-DSA-87".to_owned(),
        signing_public_key: "pk-s".to_owned(),
        signing_key_fingerprint: "fp-s".to_owned(),
        encapsulation_suite: "ML-KEM-1024".to_owned(),
        encapsulation_public_key: "pk-e".to_owned(),
        encapsulation_key_fingerprint: "fp-e".to_owned(),
        first_seen_at: "2026-01-01T00:00:00Z".to_owned(),
        provenance: IdentityPinProvenance::Observed,
    };
    upsert_trusted_user_identity_pin(&mut conn, &pin).unwrap();
    let upgraded = upsert_trusted_user_identity_pin(
        &mut conn,
        &TrustedUserIdentityPin {
            provenance: IdentityPinProvenance::SelfPin,
            first_seen_at: "2026-05-05T00:00:00Z".to_owned(),
            ..pin.clone()
        },
    )
    .unwrap();
    assert_eq!(upgraded.provenance, IdentityPinProvenance::SelfPin);
    assert_eq!(upgraded.first_seen_at, pin.first_seen_at);
    assert_eq!(
        upsert_trusted_user_identity_pin(&mut conn, &pin)
            .unwrap()
            .provenance,
        IdentityPinProvenance::SelfPin
    );
    assert!(matches!(
        upsert_trusted_user_identity_pin(
            &mut conn,
            &TrustedUserIdentityPin {
                signing_public_key: "evil".to_owned(),
                ..pin
            }
        ),
        Err(RepoError::EquivocationDetected { .. })
    ));

    let dc = UserDeviceChainCheckpoint {
        identity_trust_domain: "https://api.tearleads.test".to_owned(),
        user_id: "alice".to_owned(),
        root_signing_key_fingerprint: "fp-s".to_owned(),
        root_recovery_key_fingerprint: "fp-e".to_owned(),
        version: 2,
        state_hash: "dc-h2".to_owned(),
        updated_at: "2026-01-01".to_owned(),
    };
    advance_user_device_chain_checkpoint(&mut conn, &dc).unwrap();
    assert!(matches!(
        advance_user_device_chain_checkpoint(
            &mut conn,
            &UserDeviceChainCheckpoint {
                version: 1,
                ..dc.clone()
            }
        ),
        Err(RepoError::RollbackDetected { .. })
    ));
    assert!(matches!(
        advance_user_device_chain_checkpoint(
            &mut conn,
            &UserDeviceChainCheckpoint {
                state_hash: "dc-h2-evil".to_owned(),
                ..dc
            }
        ),
        Err(RepoError::EquivocationDetected { .. })
    ));

    let founder = OrganizationFounderPin {
        organization_id: "org-1".to_owned(),
        user_id: "alice".to_owned(),
        signing_key_fingerprint: "fp-s".to_owned(),
        genesis_state_hash: "gen-1".to_owned(),
    };
    pin_organization_founder(&mut conn, &founder).unwrap();
    assert!(matches!(
        pin_organization_founder(
            &mut conn,
            &OrganizationFounderPin {
                user_id: "mallory".to_owned(),
                ..founder
            }
        ),
        Err(RepoError::EquivocationDetected { .. })
    ));

    assert!(!is_principal_grant_retired(&mut conn, "org-1", "c-1", "p-1", "sh-1").unwrap());
    record_principal_grant_retirement(&mut conn, "org-1", "c-1", "p-1", "sh-1").unwrap();
    assert!(is_principal_grant_retired(&mut conn, "org-1", "c-1", "p-1", "sh-1").unwrap());
}

#[test]
fn security_incident_repository_aggregates_and_matches_backup_identity_validator() {
    let mut conn = open_migrated_db();
    let mut ev = tearleads_client::ports::StringMap::new();
    ev.insert("b".to_owned(), "2".to_owned());
    ev.insert("a".to_owned(), "1".to_owned());
    let ev_json = serialize_canonical_evidence_hashes(&ev).unwrap();
    assert_eq!(ev_json, r#"{"a":"1","b":"2"}"#);
    let expected_id = derive_security_incident_id(
        Some("https://api.tearleads.test"),
        "manifest_equivocation",
        "verify_manifest",
        "document",
        Some("doc-1"),
        Some("org-1"),
        &ev_json,
    );
    let write = SecurityIncidentWrite {
        trust_domain: Some("https://api.tearleads.test".to_owned()),
        code: "manifest_equivocation".to_owned(),
        operation: "verify_manifest".to_owned(),
        object_kind: "document".to_owned(),
        object_id: Some("doc-1".to_owned()),
        organization_id: Some("org-1".to_owned()),
        evidence_hashes: ev,
        detected_at: "2026-01-02T00:00:00Z".to_owned(),
        last_detected_at: "2026-01-02T00:00:00Z".to_owned(),
        occurrence_count: 1,
    };
    let saved1 = append_security_incident(&mut conn, &write)
        .unwrap()
        .unwrap();
    assert_eq!(saved1.id, expected_id);
    assert_eq!(saved1.evidence_hashes_json, ev_json);

    let saved2 = append_security_incident(
        &mut conn,
        &SecurityIncidentWrite {
            detected_at: "2026-01-01T00:00:00Z".to_owned(),
            last_detected_at: "2026-01-05T00:00:00Z".to_owned(),
            occurrence_count: 2,
            ..write
        },
    )
    .unwrap()
    .unwrap();
    assert_eq!(saved2.occurrence_count, 3);
    assert_eq!(saved2.detected_at, "2026-01-01T00:00:00Z");
    assert_eq!(saved2.last_detected_at, "2026-01-05T00:00:00Z");

    let mut backup_row = BackupRow::default();
    backup_row.set("id", BackupSqlValue::String(saved2.id));
    backup_row.set(
        "trust_domain",
        BackupSqlValue::String("https://api.tearleads.test".to_owned()),
    );
    backup_row.set(
        "code",
        BackupSqlValue::String("manifest_equivocation".to_owned()),
    );
    backup_row.set(
        "operation",
        BackupSqlValue::String("verify_manifest".to_owned()),
    );
    backup_row.set("object_kind", BackupSqlValue::String("document".to_owned()));
    backup_row.set("object_id", BackupSqlValue::String("doc-1".to_owned()));
    backup_row.set(
        "organization_id",
        BackupSqlValue::String("org-1".to_owned()),
    );
    backup_row.set("evidence_hashes", BackupSqlValue::String(ev_json));
    validate_security_incident_identity(&backup_row).unwrap();
}

#[test]
fn security_incident_retention_cap_prunes_overflow_and_returns_none_when_new_row_pruned() {
    let mut conn = open_migrated_db();
    let domain = "https://cap.tearleads.test";

    // Seed exactly MAX_SECURITY_INCIDENTS_PER_DOMAIN rows via exec_many for speed.
    let rows: Vec<Vec<SqlValue>> = (0..MAX_SECURITY_INCIDENTS_PER_DOMAIN)
        .map(|i| {
            let obj = format!("obj-{i:04}");
            let ts = format!(
                "2026-02-01T{:02}:{:02}:{:02}Z",
                i / 3600,
                (i / 60) % 60,
                i % 60
            );
            let id = derive_security_incident_id(
                Some(domain),
                "manifest_rollback",
                "verify",
                "document",
                Some(&obj),
                None,
                "{}",
            );
            vec![
                SqlValue::Text(id),
                SqlValue::Text(domain.to_owned()),
                SqlValue::Text("manifest_rollback".to_owned()),
                SqlValue::Text("verify".to_owned()),
                SqlValue::Text("document".to_owned()),
                SqlValue::Text(obj),
                SqlValue::Null,
                SqlValue::Text("{}".to_owned()),
                SqlValue::Text(ts.clone()),
                SqlValue::Text(ts),
                SqlValue::Integer(1),
            ]
        })
        .collect();
    conn.exec_many(
        r#"INSERT INTO "security_incidents" (
             id, trust_domain, code, operation, object_kind, object_id,
             organization_id, evidence_hashes, detected_at, last_detected_at, occurrence_count
           ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11)"#,
        &rows,
    )
    .unwrap();

    // Appending a 1,001st newer incident must succeed and keep count at 1,000,
    // while an older incident below the cutoff returns Ok(None) cleanly.
    let cap_write = |object_id: &str, ts: &str| SecurityIncidentWrite {
        trust_domain: Some(domain.to_owned()),
        code: "manifest_rollback".to_owned(),
        operation: "verify".to_owned(),
        object_kind: "document".to_owned(),
        object_id: Some(object_id.to_owned()),
        organization_id: None,
        evidence_hashes: tearleads_client::ports::StringMap::new(),
        detected_at: ts.to_owned(),
        last_detected_at: ts.to_owned(),
        occurrence_count: 1,
    };
    assert!(
        append_security_incident(&mut conn, &cap_write("newest-doc", "2026-03-01T00:00:00Z"))
            .unwrap()
            .is_some()
    );
    assert!(
        append_security_incident(&mut conn, &cap_write("ancient-doc", "2025-01-01T00:00:00Z"))
            .unwrap()
            .is_none()
    );

    let count = conn
        .exec(&SqlQuery {
            sql: r#"SELECT count(*) AS n FROM "security_incidents" WHERE trust_domain = ?1"#
                .to_owned(),
            bindings: vec![SqlValue::Text(domain.to_owned())],
        })
        .unwrap();
    assert_eq!(
        count.rows[0].columns.get("n"),
        Some(&SqlValue::Integer(
            i64::try_from(MAX_SECURITY_INCIDENTS_PER_DOMAIN).unwrap()
        ))
    );
}
