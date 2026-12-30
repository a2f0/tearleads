//! An edit below an outdated folder that its writer cannot open stays queued,
//! whether this device or the server finds the folder outdated first.

#![allow(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::indexing_slicing,
    clippy::too_many_lines
)]

use serde_json::{Value, json};
use tearleads_client::ports::{HttpHeader, HttpResponse};
use tearleads_client::repos::documents::{DocumentRecord, DocumentSyncFailure, upsert_document};
use tearleads_client::repos::history::{
    DocumentHistoryUpdate, HistoryUpdateState, append_history_updates, list_queued_history_updates,
};
use tearleads_client::schema::ensure_full_database_schema;
use tearleads_sqlite::NativeSqliteConnection;

use crate::blobs::PureRustBulkCrypto;
use crate::crdt::document_shape::{initialize_document_kind, set_document_text};
use crate::crdt::{
    create_document_with_peer_id, encode_base64, encode_version_vector, export_updates_since,
};
use crate::test_support::TestRng;

use crate::sync::SyncError;
use crate::sync::documents::document_sync_types::WriterKeyIdentity;
use crate::sync::proj::projections_citations::HeldProjectionCitations;
use crate::sync::runner::executor::DefaultSyncLaneExecutor;
use crate::sync::steps::doc::step_doc::DocumentSyncStepMachine;
use crate::sync::steps::step_http::{
    ConcreteStepPorts, StepHttpEnv, StepRuntimeDeps, SyncStepProgress,
};
use crate::sync::steps::step_machine_repair_fixture::{
    TestActor, build_stale_ancestor_repair_sequence,
};

fn json_resp(status: u16, body: &Value) -> HttpResponse {
    HttpResponse {
        status,
        headers: vec![HttpHeader {
            name: "content-type".to_owned(),
            value: "application/json".to_owned(),
        }],
        body: serde_json::to_vec(body).unwrap(),
    }
}

/// Seeds `document_typed_places` from `projection`'s folder paths when an isolated
/// engine test fixture didn't populate `containers` before queuing edits/uploads.
pub(in crate::sync) fn seed_typed_places_from_projection<
    S: tearleads_client::ports::StoragePort + ?Sized,
>(
    storage: &mut S,
    app_kind: &str,
    local_id: &str,
    projection: &serde_json::Value,
) {
    seed_typed_places_with_bundles(storage, app_kind, local_id, projection, None);
}

fn seed_typed_places_with_bundles<S: tearleads_client::ports::StoragePort + ?Sized>(
    storage: &mut S,
    app_kind: &str,
    local_id: &str,
    projection: &serde_json::Value,
    bundles: Option<&serde_json::Map<String, serde_json::Value>>,
) {
    use tearleads_client::ports::{SqlQuery, SqlValue};
    let doc_key = vec![
        SqlValue::Text(app_kind.to_owned()),
        SqlValue::Text(local_id.to_owned()),
    ];
    let existing = storage
        .exec(&SqlQuery {
            sql: "SELECT 1 FROM document_typed_places WHERE app_kind=?1 AND local_id=?2 AND container_id<>'' LIMIT 1"
                .to_owned(),
            bindings: doc_key.clone(),
        })
        .unwrap();
    if !existing.rows.is_empty() {
        return;
    }
    let _ = storage
        .exec(&SqlQuery {
            sql: "DELETE FROM document_typed_places WHERE app_kind=?1 AND local_id=?2 AND container_id='' AND path='/'"
                .to_owned(),
            bindings: doc_key,
        })
        .unwrap();
    let auth_paths = projection
        .get("authorizingContainerPaths")
        .and_then(serde_json::Value::as_array)
        .map_or(&[][..], Vec::as_slice);
    let pub_paths = projection
        .get("linkedContainerPublicPaths")
        .and_then(serde_json::Value::as_array)
        .map_or(&[][..], Vec::as_slice);
    for folder in auth_paths
        .iter()
        .chain(pub_paths.iter())
        .chain(std::iter::once(projection))
    {
        let Some(levels) = folder.get("path").and_then(serde_json::Value::as_array) else {
            continue;
        };
        let mut path = String::new();
        let mut folder_id: Option<String> = None;
        for level in levels.iter().rev() {
            let id = level
                .pointer("/state/containerId")
                .or_else(|| level.pointer("/manifest/objectId"))
                .or_else(|| {
                    let b = level.as_str().and_then(|h| bundles?.get(h))?;
                    b.pointer("/state/containerId")
                        .or_else(|| b.pointer("/manifest/objectId"))
                })
                .and_then(serde_json::Value::as_str);
            if let Some(id) = id {
                if folder_id.is_none() {
                    folder_id = Some(id.to_owned());
                }
                path.push_str(id);
                path.push('/');
            }
        }
        if let Some(id) = folder_id {
            path.push('/');
            let _ = storage
                .exec(&SqlQuery {
                    sql: "INSERT OR IGNORE INTO document_typed_places(app_kind,local_id,container_id,path) VALUES(?1,?2,?3,?4)"
                        .to_owned(),
                    bindings: vec![
                        SqlValue::Text(app_kind.to_owned()),
                        SqlValue::Text(local_id.to_owned()),
                        SqlValue::Text(id),
                        SqlValue::Text(path),
                    ],
                })
                .unwrap();
        }
    }
}

pub(in crate::sync) fn seed_typed_places_from_query_response<
    S: tearleads_client::ports::StoragePort + ?Sized,
>(
    storage: &mut S,
    app_kind: &str,
    local_id: &str,
    url: &str,
    resp: &tearleads_client::ports::HttpResponse,
) {
    if !url.ends_with("/writer-projections/query") || resp.status != 200 {
        return;
    }
    let Ok(parsed) = serde_json::from_slice::<serde_json::Value>(&resp.body) else {
        return;
    };
    let bundles = parsed.get("bundles").and_then(serde_json::Value::as_object);
    for item in parsed
        .get("results")
        .and_then(serde_json::Value::as_array)
        .into_iter()
        .flatten()
    {
        for key in ["projection", "metadataDocument"] {
            if let Some(proj) = item.get(key) {
                seed_typed_places_with_bundles(storage, app_kind, local_id, proj, bundles);
            }
        }
    }
}

pub(in crate::sync) fn seed_queued_doc(
    storage: &mut NativeSqliteConnection,
    local_id: &str,
    doc_id: &str,
    update_id: &str,
) {
    let doc = create_document_with_peer_id(77).unwrap();
    initialize_document_kind(&doc, "note").unwrap();
    set_document_text(&doc, "Hello through direct grant").unwrap();
    let update_bytes = export_updates_since(&doc, None).unwrap();
    upsert_document(
        storage,
        &DocumentRecord {
            app_kind: "documents".to_owned(),
            local_id: local_id.to_owned(),
            document_id: Some(doc_id.to_owned()),
            access_epoch: 1,
            access_state_hash: None,
            effective_access_level: "admin".to_owned(),
            last_commit_lsn: None,
            pending_base_version: None,
            pull_continuation: None,
            peer_salt: None,
            committed_version: None,
            recovery_generation: 0,
            recovery_document_id: None,
            snapshot_end_version: encode_version_vector(&doc),
            restored_from_backup: false,
            sync_failure: DocumentSyncFailure::None,
            updated_at: "2026-04-07T00:00:00.000Z".to_owned(),
        },
    )
    .unwrap();
    append_history_updates(
        storage,
        &[DocumentHistoryUpdate {
            id: format!("queued:{update_id}"),
            app_kind: "documents".to_owned(),
            local_id: local_id.to_owned(),
            update_data: encode_base64(&update_bytes),
            created_at: "2026-04-07T00:00:00.000Z".to_owned(),
            state: HistoryUpdateState::QueuedLocal {
                update_id: update_id.to_owned(),
                rekey_count: 0,
                partial: None,
            },
        }],
    )
    .unwrap();
}

const ORG_ID: &str = "11111111-2222-4333-8444-555555555555";
const USER_ID: &str = "44444444-5555-4666-8777-888888888888";
const DEVICE_ID: &str = "55555555-6666-4777-8888-999999999999";
const DOC_ID: &str = "33333333-4444-4555-8666-777777777777";
const LOCAL_ID: &str = "local-stale-anc";

/// Syncs a queued edit of a document in a folder that this user may write to,
/// below one that is outdated and closed to them. Returns how often the edit was
/// pushed, how often the closed folder was asked for, and how the pass ended.
fn sync_below_a_closed_folder(
    current_at_first: bool,
    stale_content_key_bundle: bool,
) -> (usize, usize, SyncError) {
    let mut storage = NativeSqliteConnection::open_memory().unwrap();
    ensure_full_database_schema(&mut storage, 1_775_044_800_000).unwrap();
    let actor = TestActor::new(41, ORG_ID, USER_ID, DEVICE_ID);
    let mut rng = TestRng(11);
    let seq = build_stale_ancestor_repair_sequence(
        &mut rng,
        &actor,
        ORG_ID,
        DOC_ID,
        stale_content_key_bundle,
    );
    let update_id = "11111111-2222-4333-8444-555555555501";
    seed_queued_doc(&mut storage, LOCAL_ID, DOC_ID, update_id);
    let mut doc_batches = seq.doc_batches;
    if current_at_first {
        doc_batches.insert(0, seq.current_doc_batch);
    }

    let mut exec =
        DefaultSyncLaneExecutor::new(actor.author.clone(), actor.caller_keys, "documents", 77);
    exec.register_trusted_signer_key(
        WriterKeyIdentity::new(USER_ID, DEVICE_ID, &actor.signer_fp),
        actor.author.signer_public_key.clone(),
    )
    .unwrap();
    let mut held = HeldProjectionCitations::default();
    let env = StepHttpEnv {
        api_origin: "https://api.example",
        bearer_token: Some("tok-1"),
        now_ms: 1_775_044_800_000,
        now_iso: "2026-04-07T00:00:05.000Z",
    };
    let mut machine = DocumentSyncStepMachine::new("documents", LOCAL_ID, DOC_ID);
    let mut incoming = None;
    let (mut pushes, mut closed_fetches, mut doc_fetches) = (0_usize, 0_usize, 0_usize);
    for _ in 0..24 {
        let mut deps = StepRuntimeDeps::<
            ConcreteStepPorts<NativeSqliteConnection, PureRustBulkCrypto, TestRng>,
        > {
            exec: &mut exec,
            storage: &mut storage,
            blob_store: None,
            crypto: &PureRustBulkCrypto,
            rng: &mut rng,
            held_citations: &mut held,
            editing_sessions: None,
            env,
        };
        let req = match machine.step(&mut deps, incoming.take()) {
            Ok(SyncStepProgress::NeedHttp(req)) => req,
            Ok(SyncStepProgress::Done(())) => panic!("the edit was sent for an outdated key"),
            Err(err) => {
                let queued = list_queued_history_updates(&mut storage, "documents", LOCAL_ID);
                assert_eq!(queued.unwrap().len(), 1, "the edit was lost");
                return (pushes, closed_fetches, err);
            }
        };
        let body: Value = serde_json::from_slice(&req.body).unwrap_or_default();
        incoming = Some(Ok(
            if req.url.ends_with("/documents/writer-projections/query") {
                doc_fetches += 1;
                json_resp(
                    200,
                    &doc_batches[(doc_fetches - 1).min(doc_batches.len() - 1)],
                )
            } else if req.url.ends_with("/containers/writer-projections/query") {
                if body["containerIds"][0] == json!(seq.stale_mid_id) {
                    closed_fetches += 1;
                    json_resp(403, &json!({ "code": "forbidden", "error": "no access" }))
                } else {
                    json_resp(200, &seq.leaf_batches[0])
                }
            } else if req.url.ends_with(&format!("/documents/{DOC_ID}/sync")) {
                pushes += 1;
                let code = "document_sync_descendant_rekeys_required";
                json_resp(409, &json!({ "code": code, "error": "rekey" }))
            } else {
                panic!("unexpected request: {}", req.url);
            },
        ));
    }
    panic!("the repair did not end");
}

#[test]
fn an_edit_below_an_outdated_folder_that_is_closed_to_its_writer_stays_queued() {
    for (current_at_first, stale_bundle, expected_pushes) in
        [(false, false, 0), (false, true, 0), (true, false, 1)]
    {
        let label = format!("current at first {current_at_first}, old bundle {stale_bundle}");
        let (pushes, closed_fetches, err) =
            sync_below_a_closed_folder(current_at_first, stale_bundle);
        assert_eq!(pushes, expected_pushes, "{label}");
        assert_eq!(closed_fetches, 1, "{label}");
        match err {
            SyncError::ContainerKekRepairInaccessible { container_id } => {
                assert_eq!(container_id, "ctr-mid", "{label}");
            }
            other => panic!("{label}: {other:?}"),
        }
    }
}
