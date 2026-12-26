//! Round-3 regression tests for online owner self-contact pull-before-merge
//! and concurrent push-response remote update import.

use std::fs;

use loro::LoroDoc;
use tearleads_client::projectors::RawFieldValue;
use tearleads_client::repos::documents::{
    DocumentRecord, DocumentSyncFailure, get_document, upsert_document,
};
use tearleads_client::repos::history::{DocumentHistoryCheckpoint, save_history_checkpoint_cas};
use tearleads_core::canonical::StringMap;
use tearleads_core::keying::base64::decode_canonical_base64;
use tearleads_engine::crdt::document_shape::{
    initialize_document_kind, read_raw_structured_fields, write_structured_fields,
};
use tearleads_engine::crdt::{
    encode_base64, encode_version_vector, export_all_updates, export_full_history_snapshot,
    export_updates_since,
};
use tearleads_engine::seed::documents::SELF_CONTACT_LOCAL_ID_PREFIX;
use tearleads_engine::sync::tail_settlement::reconstruct_document_from_storage;
use tearleads_host::targets::TargetName;

use crate::args::GlobalOptions;
use crate::cli_transfer_mock_server::TransferMockServer;
use crate::cli_transfer_tests::make_transfer_env;
use crate::cmd_seed_v9_tests::{preseed_bootstrap_docs, write_v9_cli_dataset};
use crate::error::CliError;
use crate::io_ctx::{open_account_store, resolve_credential};
use crate::online_sync_mock_crypto::{ORG_PERSONAL, USER_ID};
use crate::online_sync_mock_docs::{BuildDocSpec, build_doc_sync_update};
use crate::runner::run_cli;
use crate::test_support::{MockIo, TempDirGuard, argv};

/// Builds a signed & encrypted remote device Loro delta update for `doc_id`
/// on top of the initial `"You"` self-contact, using the same DEK (`[0x7a; 32]`).
fn build_remote_owner_delta_update(
    server: &TransferMockServer,
    doc_id: &str,
    peer_id: u64,
    fields: &[(&str, &str)],
    update_id: &str,
) -> Result<serde_json::Value, CliError> {
    let base = LoroDoc::new();
    base.set_peer_id(202)
        .map_err(|e| CliError::Runtime(e.to_string()))?;
    initialize_document_kind(&base, "contact").map_err(|e| CliError::Runtime(e.to_string()))?;
    let mut init_patch = StringMap::new();
    init_patch.insert("firstName".to_owned(), Some("You".to_owned()));
    init_patch.insert("isSelf".to_owned(), Some("1".to_owned()));
    init_patch.insert("userId".to_owned(), Some(USER_ID.to_owned()));
    write_structured_fields(&base, &init_patch).map_err(|e| CliError::Runtime(e.to_string()))?;
    base.commit();
    let base_vv = encode_version_vector(&base);

    base.set_peer_id(peer_id)
        .map_err(|e| CliError::Runtime(e.to_string()))?;
    let mut patch = StringMap::new();
    for &(k, v) in fields {
        patch.insert(k.to_owned(), Some(v.to_owned()));
    }
    write_structured_fields(&base, &patch).map_err(|e| CliError::Runtime(e.to_string()))?;
    base.commit();
    let delta_bytes = export_updates_since(&base, Some(&base_vv))
        .map_err(|e| CliError::Runtime(e.to_string()))?;

    let st = server
        .state
        .lock()
        .map_err(|_| CliError::Runtime("lock".to_owned()))?;
    let doc = st
        .docs
        .get(doc_id)
        .ok_or_else(|| CliError::Runtime("missing self-contact doc".to_owned()))?;
    let chain = st.container_chain(&doc.container_id);
    let leaf = *chain
        .last()
        .ok_or_else(|| CliError::Runtime("missing container".to_owned()))?;
    let kek_epoch_id = leaf
        .kek_level
        .get("containerKeyEpochId")
        .and_then(serde_json::Value::as_str)
        .unwrap_or("epoch-1");
    let kek_pk_b64 = leaf
        .bundle
        .pointer("/state/containerKeyPublicKey")
        .and_then(serde_json::Value::as_str)
        .ok_or_else(|| CliError::Runtime("missing containerKeyPublicKey".to_owned()))?;
    let kek_pk = decode_canonical_base64(kek_pk_b64)
        .ok_or_else(|| CliError::Runtime("bad base64".to_owned()))?;
    let auth_owned: Vec<String> = chain.iter().map(|c| c.manifest_hash.clone()).collect();
    let auth_hashes: Vec<&str> = auth_owned.iter().map(String::as_str).collect();
    let target_hash = doc
        .content_key_bundle
        .get("targetHash")
        .and_then(serde_json::Value::as_str)
        .unwrap_or("");
    let dek = [0x7a_u8; 32];
    build_doc_sync_update(
        &st.fx,
        &BuildDocSpec {
            doc_id,
            org_id: ORG_PERSONAL,
            container_id: &doc.container_id,
            container_manifest_hash: &leaf.manifest_hash,
            container_kek_epoch_id: kek_epoch_id,
            container_kek_pk: &kek_pk,
            authorizing_hashes: &auth_hashes,
            dek_seed: 0x7a,
            loro_bytes: &delta_bytes,
            update_id,
        },
        &dek,
        &doc.manifest_hash,
        target_hash,
    )
}

fn cache_stale_you_contact_locally(
    env: &crate::io_ctx::CliEnv<
        tearleads_host::keychain::MemoryKeychain,
        crate::test_support::LoopbackHttpFactory,
    >,
    self_local_id: &str,
    self_doc_id: &str,
) -> Result<(), CliError> {
    let doc = LoroDoc::new();
    doc.set_peer_id(202)
        .map_err(|e| CliError::Runtime(e.to_string()))?;
    initialize_document_kind(&doc, "contact").map_err(|e| CliError::Runtime(e.to_string()))?;
    let mut patch = StringMap::new();
    patch.insert("firstName".to_owned(), Some("You".to_owned()));
    patch.insert("isSelf".to_owned(), Some("1".to_owned()));
    patch.insert("userId".to_owned(), Some(USER_ID.to_owned()));
    write_structured_fields(&doc, &patch).map_err(|e| CliError::Runtime(e.to_string()))?;
    doc.commit();
    let _ = export_all_updates(&doc).map_err(|e| CliError::Runtime(e.to_string()))?;
    let snap = export_full_history_snapshot(&doc).map_err(|e| CliError::Runtime(e.to_string()))?;
    let vv = encode_version_vector(&doc);
    let global = GlobalOptions {
        target: TargetName::Development,
        ..GlobalOptions::default()
    };
    let cred = resolve_credential(env, &global, &mut MockIo::new())?;
    let mut store = open_account_store(env, &global, &cred)?;
    upsert_document(
        store.db_mut(),
        &DocumentRecord {
            app_kind: "documents".to_owned(),
            local_id: self_local_id.to_owned(),
            document_id: Some(self_doc_id.to_owned()),
            access_epoch: 1,
            access_state_hash: Some("synced-manifest-hash".to_owned()),
            effective_access_level: "admin".to_owned(),
            last_commit_lsn: Some("0/1".to_owned()),
            pending_base_version: Some(vv.clone()),
            pull_continuation: None,
            peer_salt: None,
            committed_version: Some(vv.clone()),
            recovery_generation: 0,
            recovery_document_id: None,
            snapshot_end_version: vv.clone(),
            restored_from_backup: false,
            sync_failure: DocumentSyncFailure::None,
            updated_at: "2026-04-01T00:00:00.000Z".to_owned(),
        },
    )?;
    let _ = save_history_checkpoint_cas(
        store.db_mut(),
        &DocumentHistoryCheckpoint {
            app_kind: "documents".to_owned(),
            local_id: self_local_id.to_owned(),
            snapshot: encode_base64(&snap),
            end_version_vector: vv,
            revision: "rev-stale".to_owned(),
            updated_at: "2026-04-01T00:00:00.000Z".to_owned(),
        },
        None,
    )?;
    store.close_now();
    Ok(())
}

#[test]
fn online_owner_merge_pulls_unpulled_remote_edit_and_concurrent_push_updates()
-> Result<(), CliError> {
    let server = TransferMockServer::start(0x76, TargetName::Development.api_origin().to_owned())?;
    let tmp = TempDirGuard::new("seed-v9-cli-owner-pull")?;
    let data_dir = tmp.path().join("data");
    let dataset_dir = tmp.path().join("v9-genesis");
    fs::create_dir_all(&data_dir)?;
    write_v9_cli_dataset(&dataset_dir)?;
    let dataset_arg = dataset_dir.to_string_lossy().into_owned();
    let mut env = make_transfer_env(Some(data_dir), &server, 0x76)?;
    let (_org_profile_id, self_doc_id) = preseed_bootstrap_docs(&server, &mut env, &tmp)?;
    let root_fp = server
        .state
        .lock()
        .map_err(|_| CliError::Runtime("lock".to_owned()))?
        .fx
        .root_sign_fp
        .clone();
    let self_local_id = format!("{SELF_CONTACT_LOCAL_ID_PREFIX}{root_fp}");

    // Local persistent DB has the stale `"You"` snapshot before another device edited it.
    cache_stale_you_contact_locally(&env, &self_local_id, &self_doc_id)?;

    // Another device pushed an unpulled remote edit setting `firstName = "ElenaRemote"`.
    let remote_edit = build_remote_owner_delta_update(
        &server,
        &self_doc_id,
        303,
        &[("firstName", "ElenaRemote"), ("notes", "Edited on phone")],
        "55555555-5555-4555-8555-000000000022",
    )?;
    // A third device concurrently pushes `notes2` returned inside the merge push response.
    let concurrent_edit = build_remote_owner_delta_update(
        &server,
        &self_doc_id,
        404,
        &[("nickname", "ConcurrentTablet")],
        "55555555-5555-4555-8555-000000000033",
    )?;
    {
        let mut st = server
            .state
            .lock()
            .map_err(|_| CliError::Runtime("lock".to_owned()))?;
        st.docs
            .get_mut(&self_doc_id)
            .ok_or_else(|| CliError::Runtime("missing self doc".to_owned()))?
            .updates
            .push(remote_edit);
        let _ = st
            .peer_updates_on_next_push
            .insert(self_doc_id.clone(), vec![concurrent_edit]);
    }

    let seed_args = argv(&[
        "seed",
        "--env",
        "development",
        "--dataset-dir",
        &dataset_arg,
    ]);
    run_cli(&seed_args, &mut env, &mut MockIo::new())?;

    // Inspect local persistent SQLite checkpoint directly: it must hold BOTH the
    // unpulled remote edit (preserved, not clobbered by "Maya") AND the concurrent
    // peer update returned in `Synced.response.updates`, plus filled missing fields!
    let global = GlobalOptions {
        target: TargetName::Development,
        ..GlobalOptions::default()
    };
    let cred = resolve_credential(&env, &global, &mut MockIo::new())?;
    let mut store = open_account_store(&env, &global, &cred)?;
    let recon = reconstruct_document_from_storage(store.db_mut(), "documents", &self_local_id, 1)?;
    let fields = read_raw_structured_fields(&recon.doc);
    assert_eq!(
        fields.get("firstName"),
        Some(&RawFieldValue::String("ElenaRemote".to_owned())),
        "unpulled remote firstName must be pulled before merge and preserved"
    );
    assert_eq!(
        fields.get("notes"),
        Some(&RawFieldValue::String("Edited on phone".to_owned()))
    );
    assert_eq!(
        fields.get("nickname"),
        Some(&RawFieldValue::String("ConcurrentTablet".to_owned())),
        "concurrent update returned on push response must be imported into checkpoint"
    );
    assert_eq!(
        fields.get("lastName"),
        Some(&RawFieldValue::String("Reyes".to_owned()))
    );
    assert_eq!(
        fields.get("email"),
        Some(&RawFieldValue::String("maya@reyes.example".to_owned()))
    );
    store.close_now();
    Ok(())
}

#[test]
fn seed_v9_online_renames_uuid_keyed_org_profile_in_place() -> Result<(), CliError> {
    let server = TransferMockServer::start(0x77, TargetName::Development.api_origin().to_owned())?;
    let tmp = TempDirGuard::new("seed-v9-uuid-org-profile")?;
    let data_dir = tmp.path().join("data");
    let dataset_dir = tmp.path().join("v9-genesis");
    fs::create_dir_all(&data_dir)?;
    write_v9_cli_dataset(&dataset_dir)?;
    let dataset_arg = dataset_dir.to_string_lossy().into_owned();
    let mut env = make_transfer_env(Some(data_dir), &server, 0x77)?;
    let (org_profile_doc_id, _self_doc_id) = preseed_bootstrap_docs(&server, &mut env, &tmp)?;
    let global = GlobalOptions {
        target: TargetName::Development,
        ..GlobalOptions::default()
    };
    let cred = resolve_credential(&env, &global, &mut MockIo::new())?;

    // Simulate an online `tearleads backup` having listed `organization_profile`
    // under `local_id == document_id` (UUID) rather than `org-profile:<org>`.
    let org_preferred_local_id = format!("org-profile:{ORG_PERSONAL}");
    let doc = LoroDoc::new();
    doc.set_peer_id(91)
        .map_err(|e| CliError::Runtime(e.to_string()))?;
    initialize_document_kind(&doc, "organization_profile")
        .map_err(|e| CliError::Runtime(e.to_string()))?;
    let mut initial = StringMap::new();
    initial.insert("name".to_owned(), Some("Personal Org".to_owned()));
    write_structured_fields(&doc, &initial).map_err(|e| CliError::Runtime(e.to_string()))?;
    doc.commit();
    let snap = export_full_history_snapshot(&doc).map_err(|e| CliError::Runtime(e.to_string()))?;
    let vv = encode_version_vector(&doc);
    let mut store = open_account_store(&env, &global, &cred)?;
    upsert_document(
        store.db_mut(),
        &DocumentRecord {
            app_kind: "documents".to_owned(),
            local_id: org_profile_doc_id.clone(),
            document_id: Some(org_profile_doc_id.clone()),
            access_epoch: 1,
            access_state_hash: None,
            effective_access_level: "admin".to_owned(),
            last_commit_lsn: None,
            pending_base_version: Some(vv.clone()),
            pull_continuation: None,
            peer_salt: Some("salt-org".to_owned()),
            committed_version: Some(vv.clone()),
            recovery_generation: 0,
            recovery_document_id: None,
            snapshot_end_version: vv.clone(),
            restored_from_backup: false,
            sync_failure: DocumentSyncFailure::None,
            updated_at: "2026-04-01T00:00:00.000Z".to_owned(),
        },
    )?;
    let _ = save_history_checkpoint_cas(
        store.db_mut(),
        &DocumentHistoryCheckpoint {
            app_kind: "documents".to_owned(),
            local_id: org_profile_doc_id.clone(),
            snapshot: encode_base64(&snap),
            end_version_vector: vv,
            revision: "rev-org-1".to_owned(),
            updated_at: "2026-04-01T00:00:00.000Z".to_owned(),
        },
        None,
    )?;
    store.close_now();

    let seed_args = argv(&[
        "seed",
        "--env",
        "development",
        "--dataset-dir",
        &dataset_arg,
    ]);
    run_cli(&seed_args, &mut env, &mut MockIo::new())?;

    let mut store = open_account_store(&env, &global, &cred)?;
    assert!(
        get_document(store.db_mut(), "documents", &org_preferred_local_id)?.is_none(),
        "seed must not create a duplicate org-profile:<org> row alongside UUID-keyed row"
    );
    let recon =
        reconstruct_document_from_storage(store.db_mut(), "documents", &org_profile_doc_id, 1)?;
    let fields = read_raw_structured_fields(&recon.doc);
    assert_eq!(
        fields.get("name"),
        Some(&RawFieldValue::String("Reyes-Okafor Household".to_owned()))
    );
    store.close_now();
    Ok(())
}
