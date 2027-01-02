//! Two-device `409` adoption & `seedTag` reconciliation regression tests for
//! `seedLocalContinuity` covering:
//! 1. Symmetric two-device seeding convergence (with pending seed attachments).
//! 2. Offline note & nested `todo_list` row edits surviving `409` + `503` push
//!    retry with exact text and zero duplicated rows.
//! 3. Open interactive editor session surviving atomic `seedTag` reconcile.
//! 4. Asymmetric `applyMemberAdditions` preserving Device B's additions.
//! 5. Incomplete verification read refusing to push duplicate local seed ops.

#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use std::collections::BTreeSet;

use serde_json::Value;
use tearleads_client::ports::{SqlQuery, StoragePort as _};
use tearleads_client::repos::device_enrollments::DeviceEnrollmentStatus;
use tearleads_client::repos::history::{DocumentHistoryUpdate, list_queued_history_updates};
use tearleads_engine::auth::device_enrollment::encode_key_epoch_secrets;
use tearleads_engine::crdt::document_shape::{list_document_rows, read_document_text};
use tearleads_engine::crdt::{
    decode_base64, decode_version_vector, encode_version_vector, get_import_blob_metadata,
    satisfies_version_vector,
};
use tearleads_engine::seed::deterministic::{derive_stable_document_id, seed_local_id};
use tearleads_engine::sync::tail_settlement::reconstruct_document_from_storage;

use crate::host_bridge::HostStoragePort;
use crate::remote::seed::tests_seed_local::{
    install_blob_key, seed_local_continuity_proto, seed_local_continuity_req,
    seed_verify_local_proto, seed_verify_local_req,
};
use crate::remote::tests_mutations::{ROOT_ID, upsert_root};
use crate::session_state::WasmEngineState;
use crate::sync::tests_live_sync::{DEV_ID, ORG_ID, USER_ID, setup_authed_engine};
use crate::test_host::{NativeCallbackHost, save_test_device_enrollment};

use super::cases::{additions_seed_assets, setup_seed_server_with_children};
use super::mock_server::SeedSyncServer;
use super::pump_until_idle;

pub(super) const RUNTIME_SEED_B: &str = "runtime-peer-seed-device-b";

pub(super) struct TwoSeededDevices {
    pub(super) host_a: NativeCallbackHost,
    pub(super) state_a: WasmEngineState,
    pub(super) host_b: NativeCallbackHost,
    pub(super) state_b: WasmEngineState,
    pub(super) server: SeedSyncServer,
    pub(super) signing_sk: Vec<u8>,
    pub(super) assets: Value,
    pub(super) dataset_sha: String,
}

pub(super) fn enroll_seed_test_device(host: &NativeCallbackHost) {
    let mut storage = HostStoragePort::new(host);
    save_test_device_enrollment(
        &mut storage,
        "https://api.example",
        USER_ID,
        DeviceEnrollmentStatus::Enrolled,
        DEV_ID,
        encode_key_epoch_secrets(&[[0x41_u8; 32]]).unwrap(),
        1,
    );
}

pub(super) fn load_doc(host: &NativeCallbackHost, local_id: &str) -> loro::LoroDoc {
    reconstruct_document_from_storage(&mut HostStoragePort::new(host), "documents", local_id, 1)
        .unwrap()
        .doc
}

/// What `host` has yet to send of a document.
pub(super) fn queued_updates(
    host: &NativeCallbackHost,
    local_id: &str,
) -> Vec<DocumentHistoryUpdate> {
    list_queued_history_updates(&mut HostStoragePort::new(host), "documents", local_id).unwrap()
}

impl TwoSeededDevices {
    pub(super) fn new(add_a: bool, add_b: bool, rng_b: u64) -> Self {
        Self::new_with_assets(additions_seed_assets(), add_a, add_b, rng_b)
    }

    pub(super) fn new_with_assets(assets: Value, add_a: bool, add_b: bool, rng_b: u64) -> Self {
        let (host_a, mut state_a, actor) = setup_authed_engine(true);
        install_blob_key(&host_a, &mut state_a, true);
        upsert_root(&host_a, &mut state_a);
        enroll_seed_test_device(&host_a);

        let host_b = NativeCallbackHost::open_memory().unwrap();
        host_b.advance_ms(86_400_000);
        host_b.start_rng_at(rng_b);
        let mut state_b = crate::sync::tests_live_sync::start_authed_engine(&host_b, &actor, true);
        install_blob_key(&host_b, &mut state_b, true);
        upsert_root(&host_b, &mut state_b);
        enroll_seed_test_device(&host_b);

        let server = setup_seed_server_with_children(&host_a, &mut state_a, &actor, &[]);
        let signing_sk = actor.author.signer_secret_key.to_vec();
        let build_req = |ref_date: &str, add: bool| {
            let mut req = seed_local_continuity_req(ORG_ID, ROOT_ID, USER_ID, &signing_sk, &assets);
            req.reference_date = Some(ref_date.to_owned());
            req.apply_member_additions = add;
            req
        };
        let seeded_a =
            seed_local_continuity_proto(&host_a, &mut state_a, &build_req("2026-04-01", add_a))
                .unwrap();
        let _ = seed_local_continuity_proto(&host_b, &mut state_b, &build_req("2026-04-02", add_b))
            .unwrap();
        let dataset_sha = seeded_a.dataset_sha256;
        Self {
            host_a,
            state_a,
            host_b,
            state_b,
            server,
            signing_sk,
            assets,
            dataset_sha,
        }
    }

    pub(super) fn doc_ids(&self, doc_key: &str) -> (String, String) {
        let local_id =
            seed_local_id(&self.signing_sk, ROOT_ID, &self.dataset_sha, doc_key).unwrap();
        let doc_id = derive_stable_document_id(&local_id);
        (local_id, doc_id)
    }

    pub(super) fn pull_on_a(&mut self, docs: &[(&str, &str)]) {
        for (local_id, doc_id) in docs {
            crate::test_host::queue_doc_sync_proto(
                &self.host_a,
                &mut self.state_a,
                local_id,
                doc_id,
            );
        }
        pump_until_idle(&self.host_a, &mut self.state_a, &mut self.server);
    }

    pub(super) fn verify_both(&mut self, expect_member_additions: bool) {
        let mut req = seed_verify_local_req(ROOT_ID, USER_ID, &self.signing_sk, &self.assets);
        req.expect_member_additions = expect_member_additions;
        assert!(
            seed_verify_local_proto(&self.host_a, &mut self.state_a, &req)
                .unwrap()
                .verified
        );
        assert!(
            seed_verify_local_proto(&self.host_b, &mut self.state_b, &req)
                .unwrap()
                .verified
        );
    }

    pub(super) fn read_both_texts(&self, local_id: &str) -> (String, String) {
        (
            read_document_text(&load_doc(&self.host_a, local_id)),
            read_document_text(&load_doc(&self.host_b, local_id)),
        )
    }

    pub(super) fn assert_no_voids(&self) {
        for (label, host) in [("dev_a", &self.host_a), ("dev_b", &self.host_b)] {
            let voids = HostStoragePort::new(host)
                .exec(&SqlQuery {
                    sql: r#"SELECT 1 FROM "document_void_updates""#.to_owned(),
                    bindings: vec![],
                })
                .unwrap();
            assert!(voids.rows.is_empty(), "{label} recorded void updates");
        }
    }

    fn assert_no_pending_attachments(&self) {
        for (label, host) in [("dev_a", &self.host_a), ("dev_b", &self.host_b)] {
            let rows = HostStoragePort::new(host)
                .exec(&SqlQuery {
                    sql: r#"SELECT local_id, slot_id FROM "document_pending_attachments""#
                        .to_owned(),
                    bindings: vec![],
                })
                .unwrap();
            assert!(rows.rows.is_empty(), "{label} pending attachments remain");
        }
    }

    fn assert_converged_with_additions(&self) {
        for (doc_key, expected_text, expected_rows) in [
            ("note/0", Some("Standalone note\nKeep synced."), 0_usize),
            (
                "folder/0/note/0",
                Some("Plan\n- Pack bag\n- Bring charger"),
                0,
            ),
            ("folder/0/file/0", None, 2),
            ("contact/0", None, 1),
        ] {
            let (local_id, _) = self.doc_ids(doc_key);
            let (doc_a, doc_b) = (
                load_doc(&self.host_a, &local_id),
                load_doc(&self.host_b, &local_id),
            );
            if let Some(text) = expected_text {
                assert_eq!(read_document_text(&doc_a), text, "dev_a {doc_key}");
                assert_eq!(read_document_text(&doc_b), text, "dev_b {doc_key}");
            }
            let (rows_a, rows_b) = (list_document_rows(&doc_a), list_document_rows(&doc_b));
            assert_eq!(rows_a.len(), expected_rows, "dev_a rows {doc_key}");
            assert_eq!(rows_b.len(), expected_rows, "dev_b rows {doc_key}");
            let ids_a: BTreeSet<_> = rows_a.iter().map(|r| r.id.as_str()).collect();
            let ids_b: BTreeSet<_> = rows_b.iter().map(|r| r.id.as_str()).collect();
            assert_eq!(ids_a.len(), expected_rows, "duplicate row ids {doc_key}");
            assert_eq!(ids_a, ids_b, "row id mismatch {doc_key}");
        }
        self.assert_no_voids();
        self.assert_no_pending_attachments();
    }
}

fn assert_queued_delta_depends_on_server_and_avoids_peers(
    host_b: &NativeCallbackHost,
    note_local: &str,
    server_vv: &str,
    dev_a_peers: &BTreeSet<u64>,
) {
    let queued = queued_updates(host_b, note_local);
    assert_eq!(queued.len(), 1);
    let meta = get_import_blob_metadata(&decode_base64(&queued[0].update_data).unwrap()).unwrap();
    assert!(
        satisfies_version_vector(Some(server_vv), &meta.dependency_version_vector).unwrap(),
        "open-session edit must not depend on discarded local seed ops: dep={} server={server_vv}",
        meta.dependency_version_vector
    );
    let end_vv = decode_version_vector(Some(&meta.partial_end_version_vector)).unwrap();
    let start_vv = decode_version_vector(Some(&meta.partial_start_version_vector)).unwrap();
    let written_peers: Vec<u64> = end_vv
        .iter()
        .filter(|(p, c)| **c > start_vv.get(p).copied().unwrap_or(0))
        .map(|(p, _)| *p)
        .collect();
    assert_ne!(written_peers, Vec::<u64>::new());
    for peer in &written_peers {
        assert!(
            !dev_a_peers.contains(peer),
            "open session must never steal Device A's peer {peer} ({dev_a_peers:?})"
        );
    }
}

fn assert_exact_todo_rows(host: &NativeCallbackHost, todo_local: &str, label: &str) {
    let rows = list_document_rows(&load_doc(host, todo_local));
    let ids: BTreeSet<&str> = rows.iter().map(|r| r.id.as_str()).collect();
    let texts: BTreeSet<&str> = rows
        .iter()
        .filter_map(|r| r.fields.get("text").map(String::as_str))
        .collect();
    assert_eq!(rows.len(), 2, "{label} duplicated todo rows: {rows:?}");
    assert_eq!(ids.len(), 2, "{label} duplicate row IDs: {rows:?}");
    assert_eq!(
        texts,
        BTreeSet::from(["Buy oat milk", "Walk dog"]),
        "{label} todo row texts mismatch"
    );
}

#[test]
fn two_devices_seeding_same_workspace_with_different_clocks_converge_via_409_without_duplication() {
    let mut env = TwoSeededDevices::new(true, true, 99);
    pump_until_idle(&env.host_a, &mut env.state_a, &mut env.server);
    pump_until_idle(&env.host_b, &mut env.state_b, &mut env.server);
    assert!(env.server.doc_create_conflicts.len() >= 5);
    assert_eq!(env.server.purge_probes.len(), 0);
    assert_eq!(
        crate::test_host::sync_status_proto(&env.host_a, &mut env.state_a).primary_attention,
        None
    );
    assert_eq!(
        crate::test_host::sync_status_proto(&env.host_b, &mut env.state_b).primary_attention,
        None
    );
    env.assert_converged_with_additions();
    env.verify_both(true);
}

#[test]
fn offline_note_and_row_edits_on_seeded_docs_survive_409_and_push_retry_without_duplication() {
    let mut env = TwoSeededDevices::new(false, false, 131);
    let (note_local, note_doc_id) = env.doc_ids("note/0");
    let (todo_local, todo_doc_id) = env.doc_ids("folder/0/file/0");

    crate::test_host::save_doc_proto(
        &env.host_b,
        &mut env.state_b,
        &note_local,
        (None, None, None),
        (
            RUNTIME_SEED_B,
            "Standalone note\nKeep synced.\nUser offline edit",
        ),
    );

    // Edit an existing seeded todo row (nested ContainerID) AND add a new row offline.
    let existing_row = list_document_rows(&load_doc(&env.host_b, &todo_local)).remove(0);
    let _ = crate::test_host::open_session_proto(
        &env.host_b,
        &mut env.state_b,
        &crate::test_host::open_session_req(&todo_local, RUNTIME_SEED_B, None, false),
    );
    let _ = crate::test_host::apply_session_edit_proto(
        &env.host_b,
        &mut env.state_b,
        &todo_local,
        crate::test_host::batch_edit(vec![
            crate::test_host::upsert_row_edit(&existing_row.id, &[("text", "Buy oat milk")], false),
            crate::test_host::upsert_row_edit(
                "user-row-walk-dog",
                &[("text", "Walk dog"), ("priority", "low"), ("order", "9")],
                true,
            ),
        ]),
        tearleads_proto::engine::v1::DocumentSessionCommitMode::Immediate,
    );

    pump_until_idle(&env.host_a, &mut env.state_a, &mut env.server);
    env.server
        .fail_next_doc_sync_push
        .insert(note_doc_id.clone(), 503);
    pump_until_idle(&env.host_b, &mut env.state_b, &mut env.server);

    let queued_after_fail = queued_updates(&env.host_b, &note_local);
    assert_eq!(queued_after_fail.len(), 1);
    assert!(!queued_after_fail[0].id.starts_with("seed-"));

    let _ = crate::test_host::sync_reset_crawl_proto(&env.host_b, &mut env.state_b);
    pump_until_idle(&env.host_b, &mut env.state_b, &mut env.server);
    env.pull_on_a(&[(&note_local, &note_doc_id), (&todo_local, &todo_doc_id)]);

    let (text_a, text_b) = env.read_both_texts(&note_local);
    let expected_text = "Standalone note\nKeep synced.\nUser offline edit";
    assert_eq!(text_a, expected_text, "dev_a note text must not duplicate");
    assert_eq!(text_b, expected_text, "dev_b note text must not duplicate");
    assert_exact_todo_rows(&env.host_a, &todo_local, "dev_a");
    assert_exact_todo_rows(&env.host_b, &todo_local, "dev_b");
    env.assert_no_voids();
}

#[test]
fn open_editor_session_survives_409_seed_reconcile_and_syncs_follow_up_edit() {
    let mut env = TwoSeededDevices::new(false, false, 173);
    let (note_local, note_doc_id) = env.doc_ids("note/0");

    let _ = crate::test_host::open_session_proto(
        &env.host_b,
        &mut env.state_b,
        &crate::test_host::open_session_req(&note_local, RUNTIME_SEED_B, None, false),
    );
    assert!(env.state_b.editing_sessions.is_open(&note_local));

    pump_until_idle(&env.host_a, &mut env.state_a, &mut env.server);
    let doc_a_before = load_doc(&env.host_a, &note_local);
    let server_vv = encode_version_vector(&doc_a_before);
    let dev_a_peers: BTreeSet<u64> = doc_a_before.oplog_vv().keys().copied().collect();

    pump_until_idle(&env.host_b, &mut env.state_b, &mut env.server);
    assert!(env.state_b.editing_sessions.is_open(&note_local));

    let expected = "Standalone note\nKeep synced.\nEdited in open session";
    let edited = crate::test_host::apply_session_edit_proto(
        &env.host_b,
        &mut env.state_b,
        &note_local,
        crate::test_host::set_text_edit(expected),
        tearleads_proto::engine::v1::DocumentSessionCommitMode::Immediate,
    );
    assert_eq!(edited.text, expected);
    assert_queued_delta_depends_on_server_and_avoids_peers(
        &env.host_b,
        &note_local,
        &server_vv,
        &dev_a_peers,
    );

    pump_until_idle(&env.host_b, &mut env.state_b, &mut env.server);
    env.pull_on_a(&[(&note_local, &note_doc_id)]);

    let (text_a, text_b) = env.read_both_texts(&note_local);
    assert_eq!(text_a, expected, "dev_a text mismatch");
    assert_eq!(text_b, expected, "dev_b text mismatch");
    env.assert_no_voids();
}

#[test]
fn asymmetric_member_additions_preserves_device_b_additions_without_duplicating_base() {
    let mut env = TwoSeededDevices::new(false, true, 211);
    pump_until_idle(&env.host_a, &mut env.state_a, &mut env.server);
    pump_until_idle(&env.host_b, &mut env.state_b, &mut env.server);
    assert!(env.server.doc_create_conflicts.len() >= 5);
    assert_eq!(env.server.purge_probes.len(), 0);

    let (note_local, note_remote) = env.doc_ids("folder/0/note/0");
    let (file_local, file_remote) = env.doc_ids("folder/0/file/0");
    env.pull_on_a(&[(&note_local, &note_remote), (&file_local, &file_remote)]);

    env.assert_converged_with_additions();
    env.verify_both(true);
}

#[test]
fn incomplete_seed_verification_read_refuses_to_push_duplicate_local_seed() {
    let mut env = TwoSeededDevices::new(false, false, 251);
    let (note_local, note_doc_id) = env.doc_ids("note/0");
    pump_until_idle(&env.host_a, &mut env.state_a, &mut env.server);
    let server_updates_before = env.server.docs[&note_doc_id].updates.len();

    env.server.force_incomplete_pull_doc = Some(note_doc_id.clone());
    pump_until_idle(&env.host_b, &mut env.state_b, &mut env.server);

    assert_eq!(
        env.server.docs[&note_doc_id].updates.len(),
        server_updates_before,
        "incomplete verify_raw must never push duplicate local seed updates"
    );
    let queued = list_queued_history_updates(
        &mut HostStoragePort::new(&env.host_b),
        "documents",
        &note_local,
    )
    .unwrap();
    assert_ne!(
        queued.len(),
        0,
        "local seed update must remain safely queued until a complete verify read succeeds"
    );
}
