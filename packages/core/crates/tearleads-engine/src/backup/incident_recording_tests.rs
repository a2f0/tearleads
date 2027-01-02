#![allow(clippy::unwrap_used, clippy::indexing_slicing)]

use tearleads_client::ports::{SqlQuery, StoragePort};
use tearleads_client::repos::incidents::{SecurityIncidentWrite, list_security_incidents};
use tearleads_client::schema::ensure_full_database_schema;
use tearleads_core::canonical::StringMap;
use tearleads_sqlite::NativeSqliteConnection;

use super::IncidentRecordingOutcome;

#[test]
fn recording_an_incident_tells_how_it_went() {
    let mut incident = SecurityIncidentWrite {
        trust_domain: Some("https://api.test".to_owned()),
        code: "object_mismatch".to_owned(),
        operation: "backup.restore".to_owned(),
        object_kind: "document".to_owned(),
        object_id: Some("doc-1".to_owned()),
        organization_id: None,
        evidence_hashes: StringMap::new(),
        detected_at: "2026-06-01".to_owned(),
        last_detected_at: "2026-06-01".to_owned(),
        occurrence_count: 1,
    };
    let mut full = NativeSqliteConnection::open_memory().unwrap();
    let failed = IncidentRecordingOutcome::of_recording(&mut full, &incident);
    assert!(
        matches!(failed, IncidentRecordingOutcome::Failed(_)),
        "no table"
    );

    ensure_full_database_schema(&mut full, 1_775_044_800_000).unwrap();
    let recorded = IncidentRecordingOutcome::of_recording(&mut full, &incident);
    let stored = list_security_incidents(&mut full, 10).unwrap();
    assert_eq!(
        recorded,
        IncidentRecordingOutcome::Recorded {
            incident_id: stored[0].id.clone(),
        }
    );

    // The device keeps the newest 1,000.
    let newer = "WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 1000)
        INSERT INTO security_incidents (id, trust_domain, code, operation, object_kind, object_id,
            organization_id, evidence_hashes, detected_at, last_detected_at, occurrence_count)
        SELECT 'newer-' || i, trust_domain, code, operation, object_kind, object_id,
            organization_id, evidence_hashes, '2026-07-01', '2026-07-01', 1
        FROM n, security_incidents";
    full.exec(&SqlQuery {
        sql: newer.to_owned(),
        bindings: Vec::new(),
    })
    .unwrap();
    incident.object_id = Some("doc-older".to_owned());
    assert_eq!(
        IncidentRecordingOutcome::of_recording(&mut full, &incident),
        IncidentRecordingOutcome::NotRetained
    );
}
