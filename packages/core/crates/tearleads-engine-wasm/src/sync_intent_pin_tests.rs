#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use serde_json::{Value, json};
use tearleads_client::ports::{
    HttpMethod, HttpRequest, PortError, SqlQuery, SqlQueryResult, SqlValue, StoragePort,
};
use tearleads_client::repos::incidents::list_security_incidents;
use tearleads_engine::sync::SyncError;
use tearleads_engine::sync::error::ContentKeyEpochPinConflictError;

use super::{
    parse_link_set_document_id, record_link_set_pending_pin_if_posting_request,
    record_rolled_back_keying_incident,
};
use crate::host_bridge::HostStoragePort;
use crate::remote_tape::{RemoteStepOutcome, run_in_remote_savepoint};
use crate::tests_remote_auth_ops::setup_sync;

fn seed_doc_with_pin<S: StoragePort>(db: &mut S, doc_id: &str, pin: &Value) {
    let raw = serde_json::to_string(pin).unwrap();
    let _ = db
        .exec(&SqlQuery {
            sql: r#"INSERT INTO "documents" (
                app_kind, local_id, document_id, access_epoch, effective_access_level,
                content_key_bundle, snapshot_end_version, restored_from_backup, updated_at
            ) VALUES ('documents', 'loc-1', ?1, 1, 'admin', ?2, '', 0, '2026-04-01T00:00:00.000Z')"#
                .to_owned(),
            bindings: vec![SqlValue::Text(doc_id.to_owned()), SqlValue::Text(raw)],
        })
        .unwrap();
}

fn read_pin<S: StoragePort>(db: &mut S) -> Option<Value> {
    let res = db
        .exec(&SqlQuery {
            sql: r#"SELECT content_key_bundle FROM "documents" WHERE app_kind = 'documents' AND local_id = 'loc-1'"#
                .to_owned(),
            bindings: Vec::new(),
        })
        .unwrap();
    let SqlValue::Text(raw) = res.rows.first()?.columns.get("content_key_bundle")? else {
        return None;
    };
    serde_json::from_str(raw.as_str()).ok()
}

fn post_req(url: &str, body: &Value) -> HttpRequest {
    HttpRequest {
        method: HttpMethod::Post,
        url: url.to_owned(),
        headers: Vec::new(),
        body: serde_json::to_vec(body).unwrap(),
    }
}

fn rotating_unlink_req(url: &str, comm_char: &str) -> HttpRequest {
    post_req(
        url,
        &json!({
            "contentKeyBundle": {
                "contentKeyEpoch": 2,
                "contentKeyCommitment": comm_char.repeat(64),
                "predecessorBridge": {
                    "predecessorEpoch": 1,
                    "predecessorCommitment": "1".repeat(64),
                },
                "signedBundle": { "organizationId": "org-1" },
            }
        }),
    )
}

fn record_pin<S: StoragePort>(
    db: &mut S,
    req: &HttpRequest,
    now_iso: &str,
) -> Result<(), SyncError> {
    record_link_set_pending_pin_if_posting_request(
        db,
        "https://api.tearleads.test",
        "documents",
        req,
        now_iso,
    )
}

#[test]
fn parse_link_set_document_id_handles_queries_and_rejects_non_document_paths() {
    assert_eq!(
        parse_link_set_document_id("https://api.tearleads.test/documents/doc-1/link"),
        Some("doc-1")
    );
    assert_eq!(
        parse_link_set_document_id(
            "https://api.tearleads.test/documents/doc-2/unlink?retry=1#frag"
        ),
        Some("doc-2")
    );
    assert_eq!(
        parse_link_set_document_id("https://api.tearleads.test/containers/c-1/unlink"),
        None
    );
    assert_eq!(
        parse_link_set_document_id("https://api.tearleads.test/documents/doc-1/sync"),
        None
    );
    assert_eq!(
        parse_link_set_document_id("https://api.tearleads.test/documents/unlink"),
        None
    );
    assert_eq!(
        parse_link_set_document_id("https://api.tearleads.test/documents//unlink"),
        None
    );
}

fn seed_default_epoch2_pin<S: StoragePort>(db: &mut S) -> Value {
    let pin = json!({
        "contentKeyEpoch": 2,
        "contentKeyCommitment": "a".repeat(64),
    });
    seed_doc_with_pin(db, "doc-1", &pin);
    pin
}

#[test]
fn carried_bundle_without_signed_bundle_is_ignored_while_rotating_yield_survives_rollback() {
    let (host, _state) = setup_sync(true);
    let mut db = HostStoragePort::new(&host);
    let old_pin = seed_default_epoch2_pin(&mut db);

    // 1) A carried (non-rotating) link bundle without `signedBundle` must NOT
    //    record a pending marker or rewind incident.
    let carried_req = post_req(
        "https://api.tearleads.test/documents/doc-1/link?x=1",
        &json!({
            "contentKeyBundle": {
                "contentKeyEpoch": 1,
                "contentKeyCommitment": "1".repeat(64),
            }
        }),
    );
    record_pin(&mut db, &carried_req, "2026-04-01T00:11:00.000Z").unwrap();
    assert_eq!(read_pin(&mut db), Some(old_pin.clone()));
    assert_eq!(list_security_incidents(&mut db, 10).unwrap().len(), 0);

    // 2) Simulate a remote-workflow tape step (e.g. ContainerDeletePurge unlink)
    //    yielding POST /documents/doc-1/unlink inside `run_in_remote_savepoint`:
    //    savepoint rollback discards inner writes, then outside the savepoint
    //    `record_link_set_pending_pin_if_posting_request` durably persists BOTH
    //    the pending self-authored marker and the `document.content_key_rewind` incident.
    let rotating_req = rotating_unlink_req(
        "https://api.tearleads.test/documents/doc-1/unlink?source=delete",
        "b",
    );
    let outcome = run_in_remote_savepoint(&mut db, |tx| {
        let _ = tx.exec(&SqlQuery {
            sql: r#"UPDATE "documents" SET content_key_bundle = '{"contentKeyEpoch":99}' WHERE local_id = 'loc-1'"#
                .to_owned(),
            bindings: Vec::new(),
        });
        RemoteStepOutcome::Yield(rotating_req.clone())
    });
    assert!(matches!(outcome, RemoteStepOutcome::Yield(_)));
    assert_eq!(read_pin(&mut db), Some(old_pin.clone()));

    record_pin(&mut db, &rotating_req, "2026-04-01T00:12:00.000Z").unwrap();
    let updated = read_pin(&mut db).unwrap();
    let pending = updated["_pendingSelfAuthored"].as_array().unwrap();
    assert_eq!(pending.len(), 1);
    assert_eq!(pending[0]["contentKeyEpoch"], 2);
    assert_eq!(pending[0]["contentKeyCommitment"], "b".repeat(64));
    let incidents = list_security_incidents(&mut db, 10).unwrap();
    assert_eq!(incidents.len(), 1);
    assert_eq!(incidents[0].code, "rollback");
    assert_eq!(incidents[0].operation, "document.content_key_rewind");
    assert_eq!(incidents[0].organization_id.as_deref(), Some("org-1"));
    let evidence: Value = serde_json::from_str(&incidents[0].evidence_hashes_json).unwrap();
    assert_eq!(evidence["expectedContentKeyEpoch"], "2");
    assert_eq!(evidence["serverContentKeyEpoch"], "1");
    assert_eq!(evidence["serverContentKeyCommitment"], "1".repeat(64));

    // 3) A retry yield for the same rewound epoch appends its commitment without
    //    emitting a duplicate `document.content_key_rewind` incident.
    let retry_req = rotating_unlink_req("https://api.tearleads.test/documents/doc-1/unlink", "e");
    record_pin(&mut db, &retry_req, "2026-04-01T00:12:30.000Z").unwrap();
    let updated_retry = read_pin(&mut db).unwrap();
    assert_eq!(
        updated_retry["_pendingSelfAuthored"]
            .as_array()
            .unwrap()
            .len(),
        2
    );
    assert_eq!(list_security_incidents(&mut db, 10).unwrap().len(), 1);
}

struct FailingSqlStorage<S> {
    inner: S,
    fail_substring: &'static str,
}

impl<S: StoragePort> StoragePort for FailingSqlStorage<S> {
    fn exec(&mut self, query: &SqlQuery) -> Result<SqlQueryResult, PortError> {
        if query.sql.contains(self.fail_substring) {
            return Err(PortError::Io("simulated storage failure".to_owned()));
        }
        self.inner.exec(query)
    }
}

#[test]
fn pending_pin_write_failure_propagates_and_rolled_back_conflict_records_rich_incident() {
    let (host, _state) = setup_sync(true);
    let mut db = HostStoragePort::new(&host);
    let old_pin = seed_default_epoch2_pin(&mut db);

    let conflict_err =
        SyncError::ContentKeyEpochPinConflict(Box::new(ContentKeyEpochPinConflictError {
            document_id: "doc-1".to_owned(),
            organization_id: Some("org-1".to_owned()),
            epoch: 2,
            pinned_commitment: "a".repeat(64),
            server_commitment: "c".repeat(64),
            incident_recorded: true,
        }));
    record_rolled_back_keying_incident(
        &mut db,
        "https://api.tearleads.test",
        "container.delete",
        "principal",
        None,
        &conflict_err,
        "2026-04-01T00:13:00.000Z",
    );
    let incidents = list_security_incidents(&mut db, 10).unwrap();
    assert_eq!(incidents.len(), 1);
    assert_eq!(incidents[0].code, "key_epoch_reuse");
    assert_eq!(incidents[0].operation, "document.content_key_epoch");
    assert_eq!(incidents[0].object_id.as_deref(), Some("doc-1"));

    let mut failing_incident = FailingSqlStorage {
        inner: db,
        fail_substring: "INSERT INTO \"security_incidents\"",
    };
    let rotating_req =
        rotating_unlink_req("https://api.tearleads.test/documents/doc-1/unlink", "d");
    let incident_err = record_pin(
        &mut failing_incident,
        &rotating_req,
        "2026-04-01T00:13:30.000Z",
    )
    .unwrap_err();
    assert!(matches!(incident_err, SyncError::Repo(_)));
    // Savepoint rolled back the marker write when the incident append failed.
    assert_eq!(read_pin(&mut failing_incident.inner), Some(old_pin));

    let mut failing = FailingSqlStorage {
        inner: failing_incident.inner,
        fail_substring: "UPDATE \"documents\" SET content_key_bundle",
    };
    let err = record_pin(&mut failing, &rotating_req, "2026-04-01T00:14:00.000Z").unwrap_err();
    assert!(matches!(err, SyncError::Port(_)));
}
