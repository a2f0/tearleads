//! Verified remote document pull and Loro reconstruction helpers shared by
//! container metadata recovery (`409` / unnamed folders) and online document
//! `409` crash recovery.

use std::collections::BTreeMap;

use loro::LoroDoc;
use serde_json::Value;
use tearleads_client::ports::{BulkCryptoPort, ClockPort, HttpPort, RngPort, StoragePort};
use tearleads_client::repos::history::{get_history_checkpoint, list_history_tail_updates};
use zeroize::Zeroizing;

use crate::crdt::{
    create_document, decode_base64, derive_peer_id, import_snapshot, import_updates,
};
use crate::sync::crypto_dek::unwrap_document_dek_from_targets;
use crate::sync::document_pull::{
    ApplyPulledPageInput, judge_and_apply_pulled_document_page, pull_document_page,
};
use crate::sync::document_sync_wire::DocumentPullFrontier;
use crate::sync::http::SyncHttpClient;
use crate::sync::mutations::{ContainerMutationContext, unwrap_container_kek_path_for_mutation};
use crate::sync::projections::fetch_document_dek_log;
use crate::sync::projections_logs::recover_document_dek_epochs;
use crate::sync::{SyncError, build_document_write_authorizations_for_updates};

use super::SeedError;
use super::container_metadata::{CONTAINER_METADATA_APP_KIND, read_container_map_display};

const MAX_DOCUMENT_PULL_PAGES: usize = 64;

/// Verified pull metadata returned by [`pull_and_apply_verified_doc_pages`].
pub(super) struct PulledDocSummary {
    pub(super) content_key_epoch: u32,
    pub(super) commit_lsn: Option<String>,
    pub(super) first_accepted_writer_user_id: Option<String>,
}

/// Pulls, verifies `WriteHeader` signatures, decrypts, and applies every remote
/// update for `(app_kind, local_id, document_id)` from `doc_projection`.
///
/// Unwraps container KEKs across every authorizing container path in
/// `doc_projection` (plus `extra_container_projection` when supplied), verifies
/// cursor monotonicity on pagination, and leaves the applied history persisted
/// in SQLite for reconstruction.
#[allow(clippy::too_many_arguments)]
pub(super) fn pull_and_apply_verified_doc_pages<S, H, K, C, R>(
    storage: &mut S,
    sync_client: &mut SyncHttpClient<'_, H, K>,
    crypto: &C,
    rng: &mut R,
    app_kind: &str,
    local_id: &str,
    document_id: &str,
    extra_container_projection: Option<&Value>,
    doc_projection: &Value,
    mutation_ctx: &ContainerMutationContext<'_>,
    known_keks: &mut BTreeMap<String, Zeroizing<[u8; 32]>>,
) -> Result<PulledDocSummary, SeedError>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
    C: BulkCryptoPort + ?Sized,
    R: RngPort + ?Sized,
{
    let unwrapped_keks = unwrap_pull_keks(
        crypto,
        extra_container_projection,
        doc_projection,
        mutation_ctx,
        known_keks,
    )?;

    let unwrapped = unwrap_doc_projection_dek(document_id, doc_projection, &unwrapped_keks)?;
    let mut deks = recover_document_dek_epochs(
        crypto,
        document_id,
        unwrapped.epoch,
        &unwrapped.current_dek,
        unwrapped.commitment,
        unwrapped.sealed_keyring,
        &[],
        &unwrapped_keks,
    )?;
    let (link_set_hash, target_hash) = extract_frontier_hashes(doc_projection)?;
    let normalized_proj = normalize_doc_projection_ids(doc_projection, document_id);
    let own_peer_id = random_peer_id(rng)?;
    let mut pull_cursor: Option<String> = None;
    let mut fetched_dek_log = false;
    let mut historical_bundles: Vec<Value> = Vec::new();
    let mut last_commit_lsn: Option<String> = None;
    let mut first_accepted_writer_user_id: Option<String> = None;

    for page_idx in 0..MAX_DOCUMENT_PULL_PAGES {
        let frontier = build_pull_frontier(
            document_id,
            unwrapped.epoch,
            &link_set_hash,
            &target_hash,
            pull_cursor.as_deref(),
        );
        let response = pull_document_page(sync_client, &frontier)?;
        if response.commit_lsn_tracked && response.commit_lsn.is_some() {
            last_commit_lsn.clone_from(&response.commit_lsn);
        }
        let missing_epoch = response
            .updates
            .iter()
            .any(|u| !deks.by_epoch.contains_key(&u.access_epoch));
        ensure_deks_for_page(
            sync_client,
            crypto,
            document_id,
            &unwrapped,
            &unwrapped_keks,
            missing_epoch,
            &mut fetched_dek_log,
            &mut historical_bundles,
            &mut deks,
        )?;
        let page_auths = build_document_write_authorizations_for_updates(
            &normalized_proj,
            &historical_bundles,
            &response.updates,
            mutation_ctx.group_policies,
        )?;
        let applied = judge_and_apply_pulled_document_page(
            storage,
            crypto,
            &response,
            &ApplyPulledPageInput {
                app_kind,
                local_id,
                organization_id: &mutation_ctx.author.organization_id,
                own_peer_id,
                deks: &deks,
                writer_public_keys: mutation_ctx.signer_public_keys,
                document_authorizations: &page_auths,
                is_first_page: page_idx == 0,
                sent_processed_cursor: None,
                rebuild_budget_bytes: None,
                projection_metadata: None,
                now_iso: mutation_ctx.now_iso,
            },
        )?;
        if first_accepted_writer_user_id.is_none() {
            first_accepted_writer_user_id =
                extract_first_accepted_writer(&applied.accepted_update_ids, &response.updates);
        }
        if !applied.has_more {
            return Ok(PulledDocSummary {
                content_key_epoch: unwrapped.epoch,
                commit_lsn: last_commit_lsn,
                first_accepted_writer_user_id,
            });
        }
        pull_cursor = next_pull_cursor(
            document_id,
            pull_cursor.as_deref(),
            response.pull_page.next_cursor,
        )?;
    }
    Err(SeedError::Sync(SyncError::Protocol(format!(
        "document pull exceeded {MAX_DOCUMENT_PULL_PAGES} pages for {document_id}"
    ))))
}

fn next_pull_cursor(
    document_id: &str,
    current: Option<&str>,
    next: Option<String>,
) -> Result<Option<String>, SeedError> {
    if next.is_none() || next.as_deref() == current {
        return Err(SeedError::Sync(SyncError::Protocol(format!(
            "document pull pagination cursor did not advance for {document_id}"
        ))));
    }
    Ok(next)
}

fn build_pull_frontier(
    document_id: &str,
    content_key_epoch: u32,
    link_set_hash: &str,
    target_hash: &str,
    pull_cursor: Option<&str>,
) -> DocumentPullFrontier {
    DocumentPullFrontier {
        document_id: document_id.to_owned(),
        content_key_epoch,
        expected_link_set_manifest_hash: link_set_hash.to_owned(),
        expected_target_hash: target_hash.to_owned(),
        local_version_vector: None,
        max_page_updates: None,
        min_lsn: None,
        processed_through_update_id: None,
        pull_cursor: pull_cursor.map(str::to_owned),
    }
}

fn normalize_doc_projection_ids(doc_projection: &Value, document_id: &str) -> Value {
    let mut normalized = doc_projection.clone();
    if let Some(obj) = normalized.as_object_mut() {
        let _ = obj
            .entry("documentId".to_owned())
            .or_insert_with(|| Value::String(document_id.to_owned()));
        if let Some(kt) = obj
            .get_mut("documentKekTargets")
            .and_then(Value::as_object_mut)
        {
            let _ = kt
                .entry("documentId".to_owned())
                .or_insert_with(|| Value::String(document_id.to_owned()));
        }
    }
    normalized
}

fn random_peer_id<R: RngPort + ?Sized>(rng: &mut R) -> Result<u64, SeedError> {
    let mut peer_seed = [0_u8; 32];
    rng.fill_bytes(&mut peer_seed)
        .map_err(|err| SeedError::Sync(err.into()))?;
    Ok(derive_peer_id(&peer_seed))
}

#[allow(clippy::too_many_arguments)]
fn ensure_deks_for_page<H, K, C>(
    sync_client: &mut SyncHttpClient<'_, H, K>,
    crypto: &C,
    document_id: &str,
    unwrapped: &UnwrappedDocDek<'_>,
    unwrapped_keks: &BTreeMap<String, Zeroizing<[u8; 32]>>,
    missing_epoch: bool,
    fetched_dek_log: &mut bool,
    historical_bundles: &mut Vec<Value>,
    deks: &mut crate::sync::projections_logs::RecoveredDocumentDeks,
) -> Result<(), SeedError>
where
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
    C: BulkCryptoPort + ?Sized,
{
    if missing_epoch && !*fetched_dek_log {
        *fetched_dek_log = true;
        let (log_epochs, recovered) =
            fetch_and_recover_dek_log(sync_client, crypto, document_id, unwrapped, unwrapped_keks)?;
        *historical_bundles = log_epochs;
        *deks = recovered;
    }
    Ok(())
}

fn fetch_and_recover_dek_log<H, K, C>(
    sync_client: &mut SyncHttpClient<'_, H, K>,
    crypto: &C,
    document_id: &str,
    unwrapped: &UnwrappedDocDek<'_>,
    unwrapped_keks: &BTreeMap<String, Zeroizing<[u8; 32]>>,
) -> Result<
    (
        Vec<Value>,
        crate::sync::projections_logs::RecoveredDocumentDeks,
    ),
    SeedError,
>
where
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
    C: BulkCryptoPort + ?Sized,
{
    let log_epochs = fetch_document_dek_log(sync_client, document_id, None, Some(unwrapped.epoch))?;
    let recovered = recover_document_dek_epochs(
        crypto,
        document_id,
        unwrapped.epoch,
        &unwrapped.current_dek,
        unwrapped.commitment,
        unwrapped.sealed_keyring,
        &log_epochs,
        unwrapped_keks,
    )?;
    Ok((log_epochs, recovered))
}

fn extract_first_accepted_writer(
    accepted_ids: &[String],
    updates: &[crate::sync::document_sync_wire::DocumentSyncUpdateWire],
) -> Option<String> {
    let first_id = accepted_ids.first()?;
    updates
        .iter()
        .find(|u| u.id == *first_id)
        .and_then(|u| u.write_header.get("writerUserId"))
        .and_then(Value::as_str)
        .map(str::to_owned)
}

fn unwrap_pull_keks<C: BulkCryptoPort + ?Sized>(
    crypto: &C,
    extra_container_projection: Option<&Value>,
    doc_projection: &Value,
    mutation_ctx: &ContainerMutationContext<'_>,
    known_keks: &mut BTreeMap<String, Zeroizing<[u8; 32]>>,
) -> Result<BTreeMap<String, Zeroizing<[u8; 32]>>, SeedError> {
    let mut unwrapped_keks = known_keks.clone();
    if let Some(ctr_proj) = extra_container_projection {
        let keks = unwrap_container_kek_path_for_mutation(
            crypto,
            ctr_proj,
            mutation_ctx.caller_keys,
            &unwrapped_keks,
        )?;
        for (ep, kek) in keks {
            unwrapped_keks.entry(ep).or_insert(kek);
        }
    }
    if let Some(paths) = doc_projection
        .get("authorizingContainerPaths")
        .and_then(Value::as_array)
    {
        for auth in paths {
            if let Ok(keks) = unwrap_container_kek_path_for_mutation(
                crypto,
                auth,
                mutation_ctx.caller_keys,
                &unwrapped_keks,
            ) {
                for (ep, kek) in keks {
                    unwrapped_keks.entry(ep).or_insert(kek);
                }
            }
        }
    }
    for (ep, kek) in &unwrapped_keks {
        known_keks.entry(ep.clone()).or_insert_with(|| kek.clone());
    }
    Ok(unwrapped_keks)
}

#[allow(clippy::too_many_arguments)]
pub(super) fn pull_remote_container_metadata<S, H, K, C, R>(
    storage: &mut S,
    sync_client: &mut SyncHttpClient<'_, H, K>,
    crypto: &C,
    rng: &mut R,
    container_id: &str,
    metadata_doc_id: &str,
    writer_projection: &Value,
    doc_projection: &Value,
    mutation_ctx: &ContainerMutationContext<'_>,
    known_keks: &mut BTreeMap<String, Zeroizing<[u8; 32]>>,
) -> Result<(Option<String>, Option<String>), SeedError>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
    C: BulkCryptoPort + ?Sized,
    R: RngPort + ?Sized,
{
    let _ = pull_and_apply_verified_doc_pages(
        storage,
        sync_client,
        crypto,
        rng,
        CONTAINER_METADATA_APP_KIND,
        container_id,
        metadata_doc_id,
        Some(writer_projection),
        doc_projection,
        mutation_ctx,
        known_keks,
    )?;
    read_display_from_storage(storage, container_id)
}

/// Reconstructs a `LoroDoc` from the persisted history checkpoint + tail updates
/// for `(app_kind, local_id)`.
pub(super) fn reconstruct_loro_from_history<S: StoragePort + ?Sized>(
    storage: &mut S,
    app_kind: &str,
    local_id: &str,
    peer_label: &[u8],
) -> Result<LoroDoc, SeedError> {
    let doc = create_document(peer_label)?;
    if let Some(cp) = get_history_checkpoint(storage, app_kind, local_id)? {
        let bytes = decode_base64(&cp.snapshot)?;
        import_snapshot(&doc, &bytes)?;
    }
    let updates = list_history_tail_updates(storage, app_kind, local_id)?;
    let decoded: Vec<Vec<u8>> = updates
        .iter()
        .map(|row| decode_base64(&row.update_data))
        .collect::<Result<Vec<_>, _>>()?;
    if !decoded.is_empty() {
        import_updates(&doc, &decoded)?;
    }
    Ok(doc)
}

pub(super) struct UnwrappedDocDek<'a> {
    pub(super) epoch: u32,
    pub(super) commitment: &'a str,
    pub(super) current_dek: Zeroizing<[u8; 32]>,
    pub(super) sealed_keyring: Option<&'a Value>,
}

fn unwrap_doc_projection_dek<'a>(
    document_id: &str,
    doc_projection: &'a Value,
    unwrapped_keks: &BTreeMap<String, Zeroizing<[u8; 32]>>,
) -> Result<UnwrappedDocDek<'a>, SeedError> {
    let bundle = doc_projection.get("contentKeyBundle").ok_or_else(|| {
        SeedError::Sync(SyncError::Protocol(
            "doc projection missing contentKeyBundle".to_owned(),
        ))
    })?;
    let epoch = u32::try_from(
        bundle
            .get("contentKeyEpoch")
            .and_then(Value::as_u64)
            .filter(|&e| e >= 1)
            .ok_or_else(|| {
                SeedError::Sync(SyncError::Protocol(
                    "doc bundle missing contentKeyEpoch".to_owned(),
                ))
            })?,
    )
    .map_err(|_| {
        SeedError::Sync(SyncError::Protocol(
            "contentKeyEpoch exceeds u32".to_owned(),
        ))
    })?;
    let commitment = bundle
        .get("contentKeyCommitment")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| {
            SeedError::Sync(SyncError::Protocol(
                "doc bundle missing contentKeyCommitment".to_owned(),
            ))
        })?;
    let current_dek = unwrap_document_dek_from_targets(
        document_id,
        epoch,
        commitment,
        bundle.get("targets").and_then(Value::as_array),
        unwrapped_keks,
    )?
    .ok_or_else(|| {
        SeedError::Sync(SyncError::Crypto(
            "unable to unwrap document DEK".to_owned(),
        ))
    })?;
    Ok(UnwrappedDocDek {
        epoch,
        commitment,
        current_dek,
        sealed_keyring: bundle.get("sealedKeyring"),
    })
}

fn extract_frontier_hashes(doc_projection: &Value) -> Result<(String, String), SeedError> {
    let link_set_hash = doc_projection
        .pointer("/documentManifest/manifestHash")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| {
            SeedError::Sync(SyncError::Protocol(
                "doc manifest missing manifestHash".to_owned(),
            ))
        })?
        .to_owned();
    let target_hash = doc_projection
        .pointer("/contentKeyBundle/targetHash")
        .or_else(|| doc_projection.pointer("/documentKekTargets/documentKeyTargetHash"))
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| {
            SeedError::Sync(SyncError::Protocol(
                "documentKekTargets missing documentKeyTargetHash".to_owned(),
            ))
        })?
        .to_owned();
    Ok((link_set_hash, target_hash))
}

fn read_display_from_storage<S: StoragePort + ?Sized>(
    storage: &mut S,
    container_id: &str,
) -> Result<(Option<String>, Option<String>), SeedError> {
    let doc = reconstruct_loro_from_history(
        storage,
        CONTAINER_METADATA_APP_KIND,
        container_id,
        b"container-metadata-read",
    )?;
    Ok(read_container_map_display(&doc))
}
