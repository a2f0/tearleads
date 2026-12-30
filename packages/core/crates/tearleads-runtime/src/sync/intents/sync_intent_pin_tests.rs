#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use serde_json::{Value, json};
use tearleads_client::ports::{
    HttpMethod, HttpRequest, PortError, SqlQuery, SqlQueryResult, SqlValue, StoragePort,
};
use tearleads_client::repos::incidents::list_security_incidents;
use tearleads_engine::sync::SyncError;

use super::{parse_link_set_document_id, record_link_set_rewind_if_posting_request};
use crate::auth::tests_remote_auth_ops::setup_sync;
use crate::host_bridge::HostStoragePort;
use crate::remote::remote_tape::{RemoteStepOutcome, run_in_remote_savepoint};

fn seed_default_epoch2_pin<S: StoragePort>(db: &mut S) -> Value {
    let pin = json!({
        "contentKeyEpoch": 2,
        "contentKeyCommitment": "a".repeat(64),
    });
    let raw = serde_json::to_string(&pin).unwrap();
    let _ = db
        .exec(&SqlQuery {
            sql: r#"INSERT INTO "documents" (
                app_kind, local_id, document_id, access_epoch, effective_access_level,
                content_key_bundle, snapshot_end_version, restored_from_backup, updated_at
            ) VALUES ('documents', 'loc-1', 'doc-1', 1, 'admin', ?1, '', 0, '2026-04-01T00:00:00.000Z')"#
                .to_owned(),
            bindings: vec![SqlValue::Text(raw)],
        })
        .unwrap();
    pin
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

fn record_rewind<S: StoragePort>(
    db: &mut S,
    req: &HttpRequest,
    now_iso: &str,
) -> Result<(), SyncError> {
    record_link_set_rewind_if_posting_request(
        db,
        "https://api.tearleads.test",
        "documents",
        req,
        now_iso,
    )
}

struct FailingIncidentStorage<S>(S);

impl<S: StoragePort> StoragePort for FailingIncidentStorage<S> {
    fn exec(&mut self, query: &SqlQuery) -> Result<SqlQueryResult, PortError> {
        if query.sql.contains("INSERT INTO \"security_incidents\"") {
            return Err(PortError::Io("simulated incident write failure".to_owned()));
        }
        self.0.exec(query)
    }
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

#[test]
fn carried_bundle_is_ignored_while_rotating_yield_audits_rewind_past_savepoint_and_propagates_errors()
 {
    let (host, _state) = setup_sync(true);
    let mut db = HostStoragePort::new(&host);
    let old_pin = seed_default_epoch2_pin(&mut db);

    // 1) A carried (non-rotating) link bundle without `signedBundle` must NOT
    //    record a rewind incident here.
    let carried_req = post_req(
        "https://api.tearleads.test/documents/doc-1/link?x=1",
        &json!({
            "contentKeyBundle": {
                "contentKeyEpoch": 1,
                "contentKeyCommitment": "1".repeat(64),
            }
        }),
    );
    record_rewind(&mut db, &carried_req, "2026-04-01T00:11:00.000Z").unwrap();
    assert_eq!(read_pin(&mut db), Some(old_pin.clone()));
    assert_eq!(list_security_incidents(&mut db, 10).unwrap().len(), 0);

    // 2) Rotating yield inside `run_in_remote_savepoint` rolls back inner writes;
    //    `record_link_set_rewind_if_posting_request` durably persists the rewind
    //    evidence outside the rolled-back savepoint.
    let rotating_req = rotating_unlink_req(
        "https://api.tearleads.test/documents/doc-1/unlink?source=delete",
        "b",
    );
    let outcome = run_in_remote_savepoint(&mut db, false, |tx| {
        let _ = tx.exec(&SqlQuery {
            sql: r#"UPDATE "documents" SET content_key_bundle = '{"contentKeyEpoch":99}' WHERE local_id = 'loc-1'"#
                .to_owned(),
            bindings: Vec::new(),
        });
        RemoteStepOutcome::Yield(rotating_req.clone())
    });
    assert!(matches!(outcome, RemoteStepOutcome::Yield(_)));
    assert_eq!(read_pin(&mut db), Some(old_pin));

    record_rewind(&mut db, &rotating_req, "2026-04-01T00:12:00.000Z").unwrap();
    let incidents = list_security_incidents(&mut db, 10).unwrap();
    assert_eq!(incidents.len(), 1);
    assert_eq!(incidents[0].code, "rollback");
    assert_eq!(incidents[0].operation, "document.content_key_rewind");
    assert_eq!(incidents[0].organization_id.as_deref(), Some("org-1"));
    let evidence: Value = serde_json::from_str(&incidents[0].evidence_hashes_json).unwrap();
    assert_eq!(evidence["expectedContentKeyEpoch"], "2");
    assert_eq!(evidence["serverContentKeyEpoch"], "1");
    assert_eq!(evidence["serverContentKeyCommitment"], "1".repeat(64));

    // 3) Retry yield for the same rewound epoch deduplicates to 1 incident row.
    let retry_req = rotating_unlink_req("https://api.tearleads.test/documents/doc-1/unlink", "e");
    record_rewind(&mut db, &retry_req, "2026-04-01T00:12:30.000Z").unwrap();
    let after_retry = list_security_incidents(&mut db, 10).unwrap();
    assert_eq!(after_retry.len(), 1);
    assert_eq!(after_retry[0].occurrence_count, 2);

    // 4) Storage errors while persisting the rewind incident propagate cleanly.
    let mut failing = FailingIncidentStorage(db);
    let err = record_rewind(&mut failing, &retry_req, "2026-04-01T00:13:00.000Z").unwrap_err();
    assert!(matches!(err, SyncError::Repo(_)));
}
