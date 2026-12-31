//! Verified remote document pull and Loro reconstruction helpers shared by
//! container metadata recovery (`409` / unnamed folders) and online document
//! `409` crash recovery.

use loro::{LoroDoc, LoroValue, ValueOrContainer};
use serde_json::Value;
use tearleads_client::ports::{BulkCryptoPort, ClockPort, HttpPort, RngPort, StoragePort};
use zeroize::Zeroizing;

use crate::crdt::derive_peer_id;
use crate::sync::coordinator::SyncLanePorts;
use crate::sync::document_pull::{
    ApplyPulledPageInput, judge_and_apply_pulled_document_page, pull_document_page,
};
use crate::sync::document_sync_wire::DocumentPullFrontier;
use crate::sync::http::SyncHttpClient;
use crate::sync::mutations::ContainerMutationContext;
use crate::sync::{SyncError, build_document_write_authorizations_for_updates, draw_new_row_salt};

use super::SeedError;
use super::container_metadata::CONTAINER_METADATA_APP_KIND;
pub(super) use super::container_metadata_pull_keys::reconstruct_loro_from_history;
use super::container_metadata_pull_keys::{
    UnwrappedDocDek, extract_frontier_hashes, fetch_and_recover_dek_log,
    recover_unwrapped_doc_deks, unwrap_doc_projection_dek, unwrap_pull_keks,
};
use super::resilience::warm_missing_update_device_signers;

const MAX_DOCUMENT_PULL_PAGES: usize = 64;

/// Verified pull metadata returned by [`pull_and_apply_verified_doc_pages`].
pub(super) struct PulledDocSummary {
    pub(super) commit_lsn: Option<String>,
    pub(super) first_accepted_writer_user_id: Option<String>,
    pub(super) accepted_update_count: usize,
}

/// Document identity and verified projections for pulling remote updates.
pub(super) struct DocPullTarget<'a> {
    pub(super) app_kind: &'a str,
    pub(super) local_id: &'a str,
    pub(super) document_id: &'a str,
    pub(super) extra_container_projection: Option<&'a Value>,
    pub(super) doc_projection: &'a Value,
}

/// Container metadata projections for pulling committed display fields.
pub(super) struct ContainerMetadataPullTarget<'a> {
    pub(super) container_id: &'a str,
    pub(super) metadata_doc_id: &'a str,
    pub(super) writer_projection: &'a Value,
    pub(super) doc_projection: &'a Value,
}

struct DekLogState<'a> {
    unwrapped: UnwrappedDocDek<'a>,
    unwrapped_keks: tearleads_core::canonical::StringMap<Zeroizing<[u8; 32]>>,
    fetched: bool,
    historical_bundles: Vec<Value>,
    deks: crate::sync::projections_logs::RecoveredDocumentDeks,
}

fn init_pull_dek_state<'a, C: BulkCryptoPort + ?Sized>(
    crypto: &C,
    target: &DocPullTarget<'a>,
    mutation_ctx: &ContainerMutationContext<'_>,
    known_keks: &mut tearleads_core::canonical::StringMap<Zeroizing<[u8; 32]>>,
) -> Result<DekLogState<'a>, SeedError> {
    let unwrapped_keks = unwrap_pull_keks(
        crypto,
        target.extra_container_projection,
        target.doc_projection,
        mutation_ctx,
        known_keks,
    )?;
    let unwrapped =
        unwrap_doc_projection_dek(target.document_id, target.doc_projection, &unwrapped_keks)?;
    let deks =
        recover_unwrapped_doc_deks(crypto, target.document_id, &unwrapped, &[], &unwrapped_keks)?;
    Ok(DekLogState {
        unwrapped,
        unwrapped_keks,
        fetched: false,
        historical_bundles: Vec::new(),
        deks,
    })
}

/// Pulls, verifies `WriteHeader` signatures, decrypts, and applies every remote
/// update for `target` from `target.doc_projection`.
///
/// Unwraps container KEKs across every authorizing container path in
/// `target.doc_projection` (plus `target.extra_container_projection` when
/// supplied), verifies cursor monotonicity on pagination, and leaves the
/// applied history persisted in SQLite for reconstruction.
pub(super) fn pull_and_apply_verified_doc_pages<S, H, K, C, R>(
    storage: &mut S,
    sync_client: &mut SyncHttpClient<'_, H, K>,
    crypto: &C,
    rng: &mut R,
    target: &DocPullTarget<'_>,
    mutation_ctx: &ContainerMutationContext<'_>,
    known_keks: &mut tearleads_core::canonical::StringMap<Zeroizing<[u8; 32]>>,
) -> Result<PulledDocSummary, SeedError>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
    C: BulkCryptoPort + ?Sized,
    R: RngPort + ?Sized,
{
    let mut dek_state = init_pull_dek_state(crypto, target, mutation_ctx, known_keks)?;
    let (link_set_hash, target_hash) = extract_frontier_hashes(target.doc_projection)?;
    let normalized_proj = normalize_doc_projection_ids(target.doc_projection, target.document_id);
    let own_peer_id = random_peer_id(rng)?;
    let new_row_salt = draw_new_row_salt(storage, rng, target.app_kind, target.local_id)?;
    let mut pull_cursor = None;
    let mut warmed_signers = None;
    let (mut last_commit_lsn, mut first_accepted_writer_user_id, mut accepted_update_count) =
        (None, None, 0_usize);

    for page_idx in 0..MAX_DOCUMENT_PULL_PAGES {
        let frontier = build_pull_frontier(
            target.document_id,
            dek_state.unwrapped.epoch,
            &link_set_hash,
            &target_hash,
            pull_cursor.as_deref(),
        );
        let response = pull_document_page(storage, sync_client, &frontier)?;
        if response.commit_lsn_tracked && response.commit_lsn.is_some() {
            last_commit_lsn.clone_from(&response.commit_lsn);
        }
        ensure_deks_for_page(
            storage,
            sync_client,
            crypto,
            target.document_id,
            &response.updates,
            &mut dek_state,
        )?;
        let page_auths = build_document_write_authorizations_for_updates(
            crate::sync::held_placements::VerifiedDocumentHeadRef::from_verified(&normalized_proj),
            crate::sync::HistoricalContentKeyBundlesRef::from_slice(&dek_state.historical_bundles),
            &response.updates,
            mutation_ctx.group_policies,
        )?;
        let page_signers = warm_missing_update_device_signers(
            storage,
            sync_client,
            &response.updates,
            &dek_state.historical_bundles,
            mutation_ctx,
            &mut warmed_signers,
        )?;
        let applied = judge_and_apply_pulled_document_page(
            storage,
            crypto,
            &response,
            &ApplyPulledPageInput {
                app_kind: target.app_kind,
                local_id: target.local_id,
                organization_id: &mutation_ctx.author.organization_id,
                own_peer_id,
                deks: &dek_state.deks,
                writer_public_keys: page_signers.as_ref(),
                document_authorizations: &page_auths,
                is_first_page: page_idx == 0,
                sent_processed_cursor: None,
                rebuild_budget_bytes: None,
                new_row_salt: new_row_salt.as_deref(),
                projection_metadata: None,
                now_iso: mutation_ctx.now_iso,
            },
        )?;
        accepted_update_count += applied.accepted_update_ids.len();
        if first_accepted_writer_user_id.is_none() {
            first_accepted_writer_user_id =
                extract_first_accepted_writer(&applied.accepted_update_ids, &response.updates);
        }
        if !applied.has_more {
            return Ok(PulledDocSummary {
                commit_lsn: last_commit_lsn,
                first_accepted_writer_user_id,
                accepted_update_count,
            });
        }
        pull_cursor = next_pull_cursor(
            target.document_id,
            pull_cursor.as_deref(),
            response.pull_page.next_cursor,
        )?;
    }
    Err(SeedError::Sync(SyncError::Protocol(format!(
        "document pull exceeded {MAX_DOCUMENT_PULL_PAGES} pages for {}",
        target.document_id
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

fn ensure_deks_for_page<S, H, K, C>(
    storage: &mut S,
    sync_client: &mut SyncHttpClient<'_, H, K>,
    crypto: &C,
    document_id: &str,
    updates: &[crate::sync::document_sync_wire::DocumentSyncUpdateWire],
    state: &mut DekLogState<'_>,
) -> Result<(), SeedError>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
    C: BulkCryptoPort + ?Sized,
{
    let missing_epoch = updates
        .iter()
        .any(|u| !state.deks.by_epoch.contains_key(&u.content_key_epoch()));
    if missing_epoch && !state.fetched {
        state.fetched = true;
        let (log_epochs, recovered) = fetch_and_recover_dek_log(
            storage,
            sync_client,
            crypto,
            document_id,
            &state.unwrapped,
            &state.unwrapped_keks,
        )?;
        state.historical_bundles = log_epochs;
        state.deks = recovered;
    }
    Ok(())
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

pub(super) fn pull_remote_container_metadata<S, H, K, C, R>(
    lane: &mut SyncLanePorts<'_, '_, S, H, C, K, R>,
    target: &ContainerMetadataPullTarget<'_>,
    mutation_ctx: &ContainerMutationContext<'_>,
    known_keks: &mut tearleads_core::canonical::StringMap<Zeroizing<[u8; 32]>>,
) -> Result<(Option<String>, Option<String>), SeedError>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
    C: BulkCryptoPort + ?Sized,
    R: RngPort + ?Sized,
{
    let _ = pull_and_apply_verified_doc_pages(
        lane.storage,
        lane.client,
        lane.crypto,
        lane.rng,
        &DocPullTarget {
            app_kind: CONTAINER_METADATA_APP_KIND,
            local_id: target.container_id,
            document_id: target.metadata_doc_id,
            extra_container_projection: Some(target.writer_projection),
            doc_projection: target.doc_projection,
        },
        mutation_ctx,
        known_keks,
    )?;
    read_display_from_storage(lane.storage, target.container_id)
}

pub(super) fn read_display_from_storage<S: StoragePort + ?Sized>(
    storage: &mut S,
    container_id: &str,
) -> Result<(Option<String>, Option<String>), SeedError> {
    let recon = crate::sync::tail_settlement::reconstruct_document_from_storage(
        storage,
        CONTAINER_METADATA_APP_KIND,
        container_id,
        1,
    )?;
    Ok(read_container_map_display(&recon.doc))
}

fn read_container_map_display(doc: &LoroDoc) -> (Option<String>, Option<String>) {
    let map = doc.get_map("container");
    let read_str = |key: &str| match map.get(key) {
        Some(ValueOrContainer::Value(LoroValue::String(s))) if !s.trim().is_empty() => {
            Some((*s).clone())
        }
        _ => None,
    };
    (read_str("name"), read_str("icon"))
}
