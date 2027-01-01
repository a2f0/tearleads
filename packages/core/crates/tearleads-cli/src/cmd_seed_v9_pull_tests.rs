//! Round-3 regression tests for online owner self-contact pull-before-merge
//! and concurrent push-response remote update import.

use loro::LoroDoc;
use tearleads_client::projectors::RawFieldValue;
use tearleads_client::repos::documents::{DocumentRecord, get_document, upsert_document};
use tearleads_client::repos::history::{DocumentHistoryCheckpoint, save_history_checkpoint_cas};
use tearleads_engine::crdt::document_shape::read_raw_structured_fields;
use tearleads_engine::crdt::{
    encode_base64, encode_version_vector, export_full_history_snapshot, export_updates_since,
};
use tearleads_engine::seed::documents::SELF_CONTACT_LOCAL_ID_PREFIX;
use tearleads_engine::sync::tail_settlement::reconstruct_document_from_storage;

use crate::cli_transfer_mock_server::TransferMockServer;
use crate::cmd_seed_v9_tests::{V9Bench, container_key, structured_doc, write_fields};
use crate::error::CliError;
use crate::online_sync_mock_crypto::{ORG_PERSONAL, USER_ID};
use crate::online_sync_mock_docs::{BuildDocSpec, build_doc_sync_update};
use crate::test_support::local_document;

const NOW: &str = "2026-04-01T00:00:00.000Z";

/// The fields of the contact that stands for a new account's owner.
const YOU_CONTACT: &[(&str, &str)] = &[("firstName", "You"), ("isSelf", "1"), ("userId", USER_ID)];

/// Builds a signed & encrypted remote device Loro delta update for `doc_id`
/// on top of the initial `"You"` self-contact, using the same DEK (`[0x7a; 32]`).
fn build_remote_owner_delta_update(
    server: &TransferMockServer,
    doc_id: &str,
    peer_id: u64,
    fields: &[(&str, &str)],
    update_id: &str,
) -> Result<serde_json::Value, CliError> {
    let base = structured_doc(202, "contact", YOU_CONTACT)?;
    let base_vv = encode_version_vector(&base);

    base.set_peer_id(peer_id)
        .map_err(|e| CliError::Runtime(e.to_string()))?;
    write_fields(&base, fields)?;
    let delta_bytes = export_updates_since(&base, Some(&base_vv))
        .map_err(|e| CliError::Runtime(e.to_string()))?;

    let st = server.lock()?;
    let doc = st
        .docs
        .get(doc_id)
        .ok_or_else(|| CliError::Runtime("missing self-contact doc".to_owned()))?;
    let chain = st.container_chain(&doc.container_id);
    let leaf = *chain
        .last()
        .ok_or_else(|| CliError::Runtime("missing container".to_owned()))?;
    let (kek_epoch_id, kek_pk) = container_key(leaf)?;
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
            container_kek_epoch_id: &kek_epoch_id,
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

/// Stores `doc` under `record`, as a copy that has nothing left to send.
fn cache_document(
    bench: &V9Bench,
    doc: &LoroDoc,
    record: DocumentRecord,
    revision: &str,
) -> Result<(), CliError> {
    let snap = export_full_history_snapshot(doc).map_err(|e| CliError::Runtime(e.to_string()))?;
    let vv = record.snapshot_end_version.clone();
    let checkpoint = DocumentHistoryCheckpoint {
        app_kind: record.app_kind.clone(),
        local_id: record.local_id.clone(),
        snapshot: encode_base64(&snap),
        end_version_vector: vv.clone(),
        revision: revision.to_owned(),
        updated_at: record.updated_at.clone(),
    };
    let mut store = bench.open_store()?;
    upsert_document(
        store.db_mut(),
        &DocumentRecord {
            pending_base_version: Some(vv.clone()),
            committed_version: Some(vv),
            ..record
        },
    )?;
    let _ = save_history_checkpoint_cas(store.db_mut(), &checkpoint, None)?;
    store.close_now();
    Ok(())
}

#[test]
fn online_owner_merge_pulls_unpulled_remote_edit_and_concurrent_push_updates()
-> Result<(), CliError> {
    let mut bench = V9Bench::start(0x76, "seed-v9-cli-owner-pull")?;
    let root_fp = bench.server.lock()?.fx.root_sign_fp.clone();
    let self_local_id = format!("{SELF_CONTACT_LOCAL_ID_PREFIX}{root_fp}");

    // Local persistent DB has the stale `"You"` snapshot before another device edited it.
    let stale = structured_doc(202, "contact", YOU_CONTACT)?;
    let vv = encode_version_vector(&stale);
    cache_document(
        &bench,
        &stale,
        DocumentRecord {
            access_state_hash: Some("synced-manifest-hash".to_owned()),
            last_commit_lsn: Some("0/1".to_owned()),
            ..local_document(&self_local_id, &bench.self_doc_id, vv, NOW)
        },
        "rev-stale",
    )?;

    // Another device pushed an unpulled remote edit setting `firstName = "ElenaRemote"`.
    let remote_edit = build_remote_owner_delta_update(
        &bench.server,
        &bench.self_doc_id,
        303,
        &[("firstName", "ElenaRemote"), ("notes", "Edited on phone")],
        "55555555-5555-4555-8555-000000000022",
    )?;
    // A third device concurrently pushes `notes2` returned inside the merge push response.
    let concurrent_edit = build_remote_owner_delta_update(
        &bench.server,
        &bench.self_doc_id,
        404,
        &[("nickname", "ConcurrentTablet")],
        "55555555-5555-4555-8555-000000000033",
    )?;
    {
        let mut st = bench.server.lock()?;
        st.docs
            .get_mut(&bench.self_doc_id)
            .ok_or_else(|| CliError::Runtime("missing self doc".to_owned()))?
            .updates
            .push(remote_edit);
        let _ = st
            .peer_updates_on_next_push
            .insert(bench.self_doc_id.clone(), vec![concurrent_edit]);
    }

    let _ = bench.run("seed", &[])?;

    // Inspect local persistent SQLite checkpoint directly: it must hold BOTH the
    // unpulled remote edit (preserved, not clobbered by "Maya") AND the concurrent
    // peer update returned in `Synced.response.updates`, plus filled missing fields!
    let mut store = bench.open_store()?;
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
    let mut bench = V9Bench::start(0x77, "seed-v9-uuid-org-profile")?;

    // Simulate an online `tearleads backup` having listed `organization_profile`
    // under `local_id == document_id` (UUID) rather than `org-profile:<org>`.
    let org_preferred_local_id = format!("org-profile:{ORG_PERSONAL}");
    let doc = structured_doc(91, "organization_profile", &[("name", "Personal Org")])?;
    let vv = encode_version_vector(&doc);
    let org_profile_doc_id = bench.org_profile_id.clone();
    cache_document(
        &bench,
        &doc,
        DocumentRecord {
            peer_salt: Some("salt-org".to_owned()),
            ..local_document(&org_profile_doc_id, &org_profile_doc_id, vv, NOW)
        },
        "rev-org-1",
    )?;

    let _ = bench.run("seed", &[])?;

    let mut store = bench.open_store()?;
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
