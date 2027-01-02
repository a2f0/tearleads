//! The lane of one device, and the documents that it reads, for tests of single sync steps.
#![allow(clippy::unwrap_used)]

use loro::LoroDoc;
use serde_json::{Value, json};
use tearleads_client::ports::StoragePort;
use tearleads_client::repos::documents::{DocumentRecord, upsert_document};
use tearleads_client::repos::history::{
    DocumentHistoryCheckpoint, DocumentHistoryUpdate, HistoryUpdateState, append_history_updates,
    save_history_checkpoint_cas,
};
use tearleads_client::schema::ensure_full_database_schema;
use tearleads_core::pqc::ml_dsa87_keygen;
use tearleads_sqlite::NativeSqliteConnection;

use super::step_doc::DocumentSyncStepMachine;
use super::step_doc_pull::DrainPullPagesStep;
use super::step_doc_verify::VerifyScratchState;
use crate::crdt::{
    encode_base64, encode_version_vector, export_full_history_snapshot, export_updates_since,
};
use crate::sync::executor::DefaultSyncLaneExecutor;
use crate::sync::mutations::wraps::CallerUnwrapKeys;
use crate::sync::proj::projections_citations::HeldProjectionCitations;
use crate::sync::step_http::StepHttpEnv;
use crate::test_support::{TestRng, TestStepDeps, author_with_keys, step_deps, synced_document};

/// When everything here was written.
pub(in crate::sync) const WRITTEN_AT: &str = "2026-04-01T00:00:00.000Z";
/// When the device syncs.
pub(in crate::sync) const SYNC: StepHttpEnv<'static> = StepHttpEnv {
    api_origin: "https://api.tearleads.test",
    bearer_token: Some("tok-1"),
    now_ms: 1_775_044_800_000,
    now_iso: "2026-04-01T00:05:00.000Z",
};

pub(in crate::sync) fn lane_in(organization_id: &str, app_kind: &str) -> DefaultSyncLaneExecutor {
    let keys = ml_dsa87_keygen(&[0x55; 32]).unwrap();
    let author = author_with_keys(organization_id, "u-1", "dev-1", keys);
    DefaultSyncLaneExecutor::new(author, CallerUnwrapKeys::default(), app_kind, 1)
}

pub(in crate::sync) fn with_step_deps<S: StoragePort, T>(
    exec: &mut DefaultSyncLaneExecutor,
    db: &mut S,
    f: impl FnOnce(&mut TestStepDeps<'_, S>) -> T,
) -> T {
    let (mut rng, mut held) = (TestRng(9), HeldProjectionCitations::default());
    f(&mut step_deps(exec, db, &mut rng, &mut held, SYNC))
}

pub(in crate::sync) fn empty_db() -> NativeSqliteConnection {
    let mut db = NativeSqliteConnection::open_memory().unwrap();
    ensure_full_database_schema(&mut db, SYNC.now_ms.try_into().unwrap()).unwrap();
    db
}

/// A document that the user administers.
pub(in crate::sync) fn held_document(
    app_kind: &str,
    local_id: &str,
    document_id: &str,
) -> DocumentRecord {
    DocumentRecord {
        effective_access_level: "admin".to_owned(),
        updated_at: WRITTEN_AT.to_owned(),
        ..synced_document(app_kind, local_id, document_id)
    }
}

/// A change to `local_id` that the server has not seen.
pub(in crate::sync) fn queued_change(
    id: &str,
    app_kind: &str,
    local_id: &str,
    update_data: String,
) -> DocumentHistoryUpdate {
    DocumentHistoryUpdate {
        id: id.to_owned(),
        app_kind: app_kind.to_owned(),
        local_id: local_id.to_owned(),
        update_data,
        created_at: WRITTEN_AT.to_owned(),
        state: HistoryUpdateState::QueuedLocal {
            update_id: "upd-1".to_owned(),
            partial: None,
            rekey_count: 0,
        },
    }
}

/// Stores `seed` as what this device began the document with, none of it sent yet.
pub(in crate::sync) fn adopt_seed(
    db: &mut NativeSqliteConnection,
    app_kind: &str,
    (local_id, document_id): (&str, &str),
    seed: &LoroDoc,
) {
    let end_version_vector = encode_version_vector(seed);
    let row = DocumentRecord {
        snapshot_end_version: end_version_vector.clone(),
        ..held_document(app_kind, local_id, document_id)
    };
    let _ = upsert_document(db, &row).unwrap();
    let checkpoint = DocumentHistoryCheckpoint {
        app_kind: app_kind.to_owned(),
        local_id: local_id.to_owned(),
        snapshot: encode_base64(&export_full_history_snapshot(seed).unwrap()),
        end_version_vector,
        revision: "seed-v1".to_owned(),
        updated_at: WRITTEN_AT.to_owned(),
    };
    assert!(save_history_checkpoint_cas(db, &checkpoint, None).unwrap());
    let changes = encode_base64(&export_updates_since(seed, None).unwrap());
    let queued = queued_change("seed-init:upd-1", app_kind, local_id, changes);
    append_history_updates(db, &[queued]).unwrap();
}

/// The document at its first key epoch.
pub(in crate::sync) fn first_projection(organization_id: &str, document_id: &str) -> Value {
    json!({
        "documentId": document_id,
        "organizationId": organization_id,
        "contentKeyBundle": { "contentKeyEpoch": 1 },
        "documentManifest": {
            "manifestHash": "mh-1",
            "state": { "documentId": document_id, "organizationId": organization_id, "epoch": 1 },
        },
    })
}

/// The sync of the document of `projection`, and its read of the whole signed history, which
/// ended as `read` sets it.
pub(in crate::sync) fn after_reading(
    app_kind: &str,
    (local_id, document_id): (&str, &str),
    projection: Value,
    read: impl FnOnce(&mut VerifyScratchState),
) -> (DocumentSyncStepMachine, DrainPullPagesStep) {
    let mut machine = DocumentSyncStepMachine::new(app_kind, local_id, document_id);
    machine.doc_projection = Some(projection.clone());
    let mut pull = machine.read_pages(projection).verifying();
    read(pull.verify.as_mut().unwrap());
    (machine, pull)
}
