use std::cell::{Cell, RefCell};
use std::collections::BTreeMap;

use serde_json::{Value, json};
use tearleads_client::ports::{PortError, SqlQuery, SqlValue, StoragePort};
use tearleads_core::hash::sha256_bytes;
use tearleads_core::keying::base64::{decode_canonical_base64, encode_canonical_base64};
use tearleads_engine::sync::hex_lower;
use tearleads_sqlite::NativeSqliteConnection;

use crate::commands::dispatch_engine_command;
use crate::host_bridge::EngineHostCallbacks;
use crate::sql_codec::{decode_sql_value, encode_sql_value};

struct NativeCallbackHost {
    db: RefCell<NativeSqliteConnection>,
    blobs: RefCell<BTreeMap<String, Vec<u8>>>,
    now_ms: Cell<u64>,
    rng_counter: Cell<u64>,
}

impl NativeCallbackHost {
    fn open_memory() -> Result<Self, Box<dyn std::error::Error>> {
        let conn = NativeSqliteConnection::open_memory()?;
        Ok(Self {
            db: RefCell::new(conn),
            blobs: RefCell::new(BTreeMap::new()),
            now_ms: Cell::new(1_775_044_800_000),
            rng_counter: Cell::new(1),
        })
    }
}

impl EngineHostCallbacks for NativeCallbackHost {
    fn sql_exec(&self, request_json: &[u8]) -> Vec<u8> {
        let Ok(Value::Object(obj)) = serde_json::from_slice::<Value>(request_json) else {
            return json!({"ok": false, "kind": "invalid_input", "message": "bad json"})
                .to_string()
                .into_bytes();
        };
        let sql = obj
            .get("sql")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_owned();
        let raw_binds = obj
            .get("bindings")
            .and_then(Value::as_array)
            .map_or(&[][..], Vec::as_slice);
        let mut bindings = Vec::with_capacity(raw_binds.len());
        for b in raw_binds {
            match decode_sql_value(b) {
                Ok(v) => bindings.push(v),
                Err(e) => {
                    return json!({"ok": false, "kind": "invalid_input", "message": e.to_string()})
                        .to_string()
                        .into_bytes();
                }
            }
        }
        let res = self.db.borrow_mut().exec(&SqlQuery { sql, bindings });
        match res {
            Ok(out) => {
                let columns: Vec<String> = out
                    .rows
                    .first()
                    .map(|r| r.columns.keys().cloned().collect())
                    .unwrap_or_default();
                let mut rows = Vec::with_capacity(out.rows.len());
                for r in &out.rows {
                    let vals: Vec<Value> = columns
                        .iter()
                        .map(|c| {
                            r.columns
                                .get(c)
                                .and_then(|v| encode_sql_value(v).ok())
                                .unwrap_or(Value::Null)
                        })
                        .collect();
                    rows.push(Value::Array(vals));
                }
                json!({
                    "ok": true,
                    "columns": columns,
                    "rows": rows,
                    "rowsAffected": out.rows_affected,
                })
                .to_string()
                .into_bytes()
            }
            Err(err) => {
                let kind = match err {
                    PortError::Busy(_) => "busy",
                    PortError::Unavailable(_) => "unavailable",
                    PortError::InvalidInput(_) => "invalid_input",
                    PortError::CryptoFailed(_) => "crypto_failed",
                    PortError::Io(_) => "io",
                };
                json!({"ok": false, "kind": kind, "message": err.to_string()})
                    .to_string()
                    .into_bytes()
            }
        }
    }

    fn blob_op(&self, request_json: &[u8]) -> Vec<u8> {
        let Ok(Value::Object(obj)) = serde_json::from_slice::<Value>(request_json) else {
            return json!({"ok": false, "message": "bad blob json"})
                .to_string()
                .into_bytes();
        };
        let op = obj.get("op").and_then(Value::as_str).unwrap_or("");
        let key = obj.get("key").and_then(Value::as_str).unwrap_or("");
        match op {
            "read" => {
                let data = self
                    .blobs
                    .borrow()
                    .get(key)
                    .map_or(Value::Null, |b| Value::String(encode_canonical_base64(b)));
                json!({"ok": true, "data": data}).to_string().into_bytes()
            }
            "write" => {
                let b64 = obj.get("data").and_then(Value::as_str).unwrap_or("");
                match decode_canonical_base64(b64) {
                    Some(bytes) => {
                        self.blobs.borrow_mut().insert(key.to_owned(), bytes);
                        json!({"ok": true}).to_string().into_bytes()
                    }
                    None => json!({"ok": false, "message": "bad base64"})
                        .to_string()
                        .into_bytes(),
                }
            }
            "delete" => {
                let _ = self.blobs.borrow_mut().remove(key);
                json!({"ok": true}).to_string().into_bytes()
            }
            "list" => {
                let keys: Vec<String> = self.blobs.borrow().keys().cloned().collect();
                json!({"ok": true, "keys": keys}).to_string().into_bytes()
            }
            _ => json!({"ok": false, "message": "unknown blob op"})
                .to_string()
                .into_bytes(),
        }
    }

    fn now_ms(&self) -> u64 {
        self.now_ms.get()
    }

    fn fill_random(&self, dst: &mut [u8]) -> Result<(), PortError> {
        for slot in dst.iter_mut() {
            let next = self
                .rng_counter
                .get()
                .wrapping_mul(6_364_136_223_846_793_005)
                .wrapping_add(1);
            self.rng_counter.set(next);
            *slot = u8::try_from((next >> 33) & 0xFF).unwrap_or(0);
        }
        Ok(())
    }
}

fn call_cmd_raw(host: &NativeCallbackHost, method: &str, params: &Value) -> Value {
    let req = serde_json::to_vec(&json!({ "method": method, "params": params }))
        .unwrap_or_else(|_| b"{}".to_vec());
    let resp_bytes = dispatch_engine_command(host, &req);
    serde_json::from_slice(&resp_bytes).unwrap_or(Value::Null)
}

fn call_cmd(host: &NativeCallbackHost, method: &str, params: &Value) -> Result<Value, String> {
    let resp = call_cmd_raw(host, method, params);
    if resp.get("ok").and_then(Value::as_bool) == Some(true) {
        Ok(resp.get("result").cloned().unwrap_or(Value::Null))
    } else {
        Err(resp
            .get("message")
            .and_then(Value::as_str)
            .unwrap_or("command failed")
            .to_owned())
    }
}

fn seed_workspace_docs(
    host: &NativeCallbackHost,
    blob_bytes: &[u8],
) -> Result<(), Box<dyn std::error::Error>> {
    let ver = call_cmd(host, "version", &json!({}))?;
    assert_eq!(ver["schemaVersion"], 25);

    let mig = call_cmd(host, "migrateSchema", &json!({}))?;
    assert_eq!(mig["tableCount"], 74);

    let _ = call_cmd(
        host,
        "upsertContainer",
        &json!({
            "id": "c-work",
            "organizationId": "org-1",
            "displayName": "Work",
            "effectiveAccessLevel": "admin",
        }),
    )?;
    let containers = call_cmd(host, "listContainers", &json!({"organizationId": "org-1"}))?;
    assert_eq!(containers["containers"].as_array().map(Vec::len), Some(1));

    let blob_sha = hex_lower(&sha256_bytes(blob_bytes));
    let _ = call_cmd(
        host,
        "writeBlob",
        &json!({
            "storageKey": "att-blob-1",
            "dataBase64": encode_canonical_base64(blob_bytes),
        }),
    )?;
    let saved = call_cmd(
        host,
        "saveDocument",
        &json!({
            "localId": "doc-note-1",
            "documentId": "srv-note-1",
            "containerId": "c-work",
            "organizationId": "org-1",
            "documentKind": "note",
            "text": "Architecture Plan\n\nZero postMessage SQLite in worker.",
            "attachments": [{
                "slotId": "slot-1",
                "storageKey": "att-blob-1",
                "blobId": "blob-1",
                "name": "spec.bin",
                "mimeType": "application/octet-stream",
                "byteLength": blob_bytes.len(),
                "contentSha256": blob_sha,
            }],
        }),
    )?;
    assert_eq!(saved["title"], "Architecture Plan");
    assert_eq!(saved["searchIndexed"], true);

    let _ = call_cmd(
        host,
        "saveDocument",
        &json!({
            "localId": "doc-env-1",
            "containerId": "c-work",
            "organizationId": "org-1",
            "documentKind": "env_file",
            "fields": { "fileName": "prod.env" },
            "rows": [{ "id": "r1", "fields": { "key": "STRIPE_KEY", "value": "ultra_secret_tok_999" } }],
        }),
    )?;

    let _ = call_cmd(
        host,
        "saveDocument",
        &json!({
            "localId": "doc-cal-1",
            "containerId": "c-work",
            "organizationId": "org-1",
            "documentKind": "calendar",
            "fields": { "name": "Launch Calendar" },
            "rows": [{
                "id": "ev-1",
                "fields": {
                    "title": "Rust Engine Cutover",
                    "startDate": "2026-05-10",
                    "endDate": "2026-05-10",
                    "allDay": "true",
                }
            }],
        }),
    )?;
    Ok(())
}

#[test]
fn engine_wasm_dispatcher_runs_schema_docs_search_calendar_and_backup_roundtrip()
-> Result<(), Box<dyn std::error::Error>> {
    let host = NativeCallbackHost::open_memory()?;
    let blob_bytes = b"co-located-worker-blob-payload";
    seed_workspace_docs(&host, blob_bytes)?;

    let hits = call_cmd(&host, "searchDocuments", &json!({ "query": "postMessage" }))?;
    assert_eq!(hits["localIds"], json!(["doc-note-1"]));
    let secret_hits = call_cmd(
        &host,
        "searchDocuments",
        &json!({ "query": "ultra_secret_tok_999" }),
    )?;
    assert_eq!(secret_hits["localIds"], json!([]));

    let cal = call_cmd(
        &host,
        "queryCalendar",
        &json!({ "startDate": "2026-05-01", "endDate": "2026-05-31" }),
    )?;
    assert_eq!(cal["items"][0]["title"], "Rust Engine Cutover");

    let exported = call_cmd(
        &host,
        "exportBackup",
        &json!({
            "password": "worker-backup-passphrase",
            "kdfIterations": 1000,
            "includeBlobs": true,
            "signingFingerprint": "1".repeat(64),
        }),
    )?;
    assert_eq!(exported["blobCount"], 1);
    let archive_b64 = exported["archiveBase64"].as_str().unwrap_or("");

    assert!(
        call_cmd(
            &host,
            "inspectBackup",
            &json!({ "archiveBase64": archive_b64, "password": "wrong" }),
        )
        .is_err()
    );
    let inspected = call_cmd(
        &host,
        "inspectBackup",
        &json!({ "archiveBase64": archive_b64, "password": "worker-backup-passphrase" }),
    )?;
    assert_eq!(inspected["encrypted"], true);

    let fresh = NativeCallbackHost::open_memory()?;
    let _ = call_cmd(&fresh, "migrateSchema", &json!({}))?;
    let restored = call_cmd(
        &fresh,
        "restoreBackup",
        &json!({
            "archiveBase64": archive_b64,
            "password": "worker-backup-passphrase",
            "trustDomain": "https://api.tearleads.com",
        }),
    )?;
    assert_eq!(restored["restoredBlobCount"], 1);
    assert_eq!(
        fresh.blobs.borrow().get("att-blob-1").map(Vec::as_slice),
        Some(blob_bytes.as_slice())
    );
    let restored_doc = call_cmd(&fresh, "readDocument", &json!({ "localId": "doc-note-1" }))?;
    assert!(
        restored_doc["text"]
            .as_str()
            .unwrap_or("")
            .contains("Zero postMessage SQLite")
    );
    let restored_search = call_cmd(
        &fresh,
        "searchDocuments",
        &json!({ "query": "postMessage" }),
    )?;
    assert_eq!(restored_search["localIds"], json!(["doc-note-1"]));
    Ok(())
}

#[test]
fn sql_codec_roundtrips_i64_extremes_and_binary_blobs_losslessly() -> Result<(), PortError> {
    for val in [
        SqlValue::Null,
        SqlValue::Integer(i64::MIN),
        SqlValue::Integer(i64::MAX),
        SqlValue::Integer(9_007_199_254_740_993),
        SqlValue::Real(3.25),
        SqlValue::Text("café 🚀".to_owned()),
        SqlValue::Blob(vec![0, 1, 254, 255]),
    ] {
        let encoded = encode_sql_value(&val)?;
        let decoded = decode_sql_value(&encoded)?;
        assert_eq!(decoded, val);
    }
    assert!(encode_sql_value(&SqlValue::Real(f64::NAN)).is_err());
    Ok(())
}

#[test]
fn save_document_refuses_remotely_purged_and_read_missing_returns_not_found()
-> Result<(), Box<dyn std::error::Error>> {
    let host = NativeCallbackHost::open_memory()?;
    let _ = call_cmd(&host, "migrateSchema", &json!({}))?;

    // Missing document returns structured not_found instead of an empty LoroDoc.
    let missing = call_cmd_raw(&host, "readDocument", &json!({ "localId": "missing-id" }));
    assert_eq!(missing["ok"], false);
    assert_eq!(missing["code"], "not_found");

    // Validation refuses invalid kdfIterations, silent plaintext backups, and non-string row cells.
    let bad_org = call_cmd_raw(&host, "listContainers", &json!({ "organizationId": "" }));
    assert_eq!(bad_org["ok"], false);
    assert_eq!(bad_org["code"], "invalid_params");
    let bad_kdf = call_cmd_raw(
        &host,
        "exportBackup",
        &json!({ "password": "pw", "kdfIterations": 0 }),
    );
    assert_eq!(bad_kdf["ok"], false);
    assert_eq!(bad_kdf["code"], "invalid_params");
    for bad_export in [
        json!({}),
        json!({ "password": "" }),
        json!({ "password": 123 }),
        json!({ "password": null }),
        json!({ "password": "", "allowUnencrypted": true }),
        json!({ "allowUnencrypted": false }),
    ] {
        let refused_export = call_cmd_raw(&host, "exportBackup", &bad_export);
        assert_eq!(refused_export["ok"], false);
        assert_eq!(refused_export["code"], "invalid_params");
    }
    let explicit_plain = call_cmd(
        &host,
        "exportBackup",
        &json!({ "allowUnencrypted": true, "includeBlobs": false }),
    )?;
    let inspected_plain = call_cmd(
        &host,
        "inspectBackup",
        &json!({ "archiveBase64": explicit_plain["archiveBase64"] }),
    )?;
    assert_eq!(inspected_plain["encrypted"], false);
    let bad_row = call_cmd_raw(
        &host,
        "saveDocument",
        &json!({
            "localId": "doc-bad-row",
            "documentKind": "env_file",
            "rows": [{ "id": "r1", "fields": { "key": 123 } }],
        }),
    );
    assert_eq!(bad_row["ok"], false);
    assert_eq!(bad_row["code"], "invalid_params");

    // Create a note, mark it terminally remotely_purged and remove projection, then prove
    // saveDocument refuses to mutate history or resurrect projections.
    let _ = call_cmd(
        &host,
        "saveDocument",
        &json!({ "localId": "doc-purged", "documentKind": "note", "text": "Original secret" }),
    )?;
    {
        let mut db = host.db.borrow_mut();
        let _ = db.exec(&SqlQuery {
            sql: "UPDATE documents SET sync_failure_code = 'remotely_purged', \
                  sync_failure_message = 'purged by admin', \
                  sync_failure_attempted_at = '2026-04-01T00:00:00.000Z' \
                  WHERE app_kind = 'documents' AND local_id = 'doc-purged'"
                .to_owned(),
            bindings: Vec::new(),
        })?;
        let _ = db.exec(&SqlQuery {
            sql: "DELETE FROM document_projection WHERE local_id = 'doc-purged'".to_owned(),
            bindings: Vec::new(),
        })?;
    }
    let before_count = host.db.borrow_mut().exec(&SqlQuery {
        sql: "SELECT COUNT(*) AS cnt FROM document_history_updates WHERE local_id = 'doc-purged'"
            .to_owned(),
        bindings: Vec::new(),
    })?;

    let refused = call_cmd_raw(
        &host,
        "saveDocument",
        &json!({ "localId": "doc-purged", "text": "Attempted resurrection" }),
    );
    assert_eq!(refused["ok"], false);
    assert_eq!(refused["code"], "document_remotely_purged");

    let after_count = host.db.borrow_mut().exec(&SqlQuery {
        sql: "SELECT COUNT(*) AS cnt FROM document_history_updates WHERE local_id = 'doc-purged'"
            .to_owned(),
        bindings: Vec::new(),
    })?;
    assert_eq!(before_count.rows, after_count.rows);
    let proj_rows = host.db.borrow_mut().exec(&SqlQuery {
        sql: "SELECT local_id FROM document_projection WHERE local_id = 'doc-purged'".to_owned(),
        bindings: Vec::new(),
    })?;
    assert_eq!(proj_rows.rows.len(), 0);
    Ok(())
}
