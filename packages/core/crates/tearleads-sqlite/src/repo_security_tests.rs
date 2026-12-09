#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use std::collections::BTreeMap;

use tearleads_client::backup::anchors_terminal::validate_security_incident_identity;
use tearleads_client::backup::table::{BackupRow, BackupSqlValue};
use tearleads_client::repos::RepoError;
use tearleads_client::repos::checkpoints::{
    AccessManifestCheckpoint, DocumentPurgeCheckpoint, advance_access_manifest_checkpoint,
    advance_principal_policy_checkpoint, record_document_purge_checkpoint,
};
use tearleads_client::repos::identity_pins::{
    IdentityPinProvenance, TrustedUserIdentityPin, UserDeviceChainCheckpoint,
    advance_user_device_chain_checkpoint, upsert_trusted_user_identity_pin,
};
use tearleads_client::repos::incidents::{
    SecurityIncidentRecord, append_security_incident, derive_security_incident_id,
    serialize_canonical_evidence_hashes,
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
    advance_principal_policy_checkpoint(&mut conn, "group", "g-1", "org-1", 4, "sh4", "2026-01-01")
        .unwrap();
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
            &UserDeviceChainCheckpoint { version: 1, ..dc }
        ),
        Err(RepoError::RollbackDetected { .. })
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
    let mut ev = BTreeMap::new();
    ev.insert("b".to_owned(), "2".to_owned());
    ev.insert("a".to_owned(), "1".to_owned());
    let ev_json = serialize_canonical_evidence_hashes(&ev).unwrap();
    assert_eq!(ev_json, r#"{"a":"1","b":"2"}"#);
    let id = derive_security_incident_id(
        Some("https://api.tearleads.test"),
        "manifest_equivocation",
        "verify_manifest",
        "document",
        Some("doc-1"),
        Some("org-1"),
        &ev_json,
    );
    let inc = SecurityIncidentRecord {
        id: id.clone(),
        trust_domain: Some("https://api.tearleads.test".to_owned()),
        code: "manifest_equivocation".to_owned(),
        operation: "verify_manifest".to_owned(),
        object_kind: "document".to_owned(),
        object_id: Some("doc-1".to_owned()),
        organization_id: Some("org-1".to_owned()),
        evidence_hashes_json: ev_json.clone(),
        detected_at: "2026-01-02T00:00:00Z".to_owned(),
        last_detected_at: "2026-01-02T00:00:00Z".to_owned(),
        occurrence_count: 1,
    };
    let saved1 = append_security_incident(&mut conn, &inc).unwrap();
    let saved2 = append_security_incident(
        &mut conn,
        &SecurityIncidentRecord {
            detected_at: "2026-01-01T00:00:00Z".to_owned(),
            last_detected_at: "2026-01-05T00:00:00Z".to_owned(),
            occurrence_count: 2,
            ..saved1
        },
    )
    .unwrap();
    assert_eq!(saved2.occurrence_count, 3);
    assert_eq!(saved2.detected_at, "2026-01-01T00:00:00Z");
    assert_eq!(saved2.last_detected_at, "2026-01-05T00:00:00Z");

    let mut backup_row = BackupRow::default();
    backup_row.set("id", BackupSqlValue::String(id));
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
