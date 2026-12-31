//! Schema-v9 online post-seed operations for `tearleads seed`:
//! 1. Renaming the owner's `organization_profile` document (`spec.organization_name`),
//! 2. Linking multi-folder documents (`folder.linked_documents`) via `mutate_document_link_set`,
//! 3. Setting `primaryDocumentId` (`folder.primary_document`) via `set_container_primary_document`,
//! 4. Provisioning inbound external peer-organization shares (`spec.external_shares`) when `--roster` is enabled.
//!
//! Server-synced enhancements (`linkedDocuments` and `primaryDocument`) follow
//! state convergence on re-runs — adding missing links and filling only blank
//! `primaryDocumentId` slots (preserving any user-customised non-empty value) —
//! whereas device-local browser favorites track a one-time per-scope marker.

use tearleads_client::ports::{ClockPort, HttpPort, RngPort};
use tearleads_client::repos::containers::get_container;
use tearleads_client::repos::documents::{
    find_document_by_server_id, list_document_container_links, replace_document_container_links,
};
use tearleads_client::repos::history::{
    DocumentHistoryUpdate, HistoryUpdateState, PartialVersionRange, append_history_updates,
    list_queued_history_updates,
};
use tearleads_client::repos::typed_places::choose_folders;
use tearleads_core::canonical::StringMap;
use tearleads_engine::blobs::PureRustBulkCrypto;
use tearleads_engine::crdt::{encode_base64, get_import_blob_metadata};
use tearleads_engine::editing::{CONTAINER_METADATA_APP_KIND, set_container_primary_document};
use tearleads_engine::seed::deterministic::derive_stable_document_id;
use tearleads_engine::seed::documents::ContinuityFolder;
use tearleads_engine::seed::prepare_org_profile_rename_delta;
use tearleads_engine::seed::runner::SeedContinuityOnlineReport;
use tearleads_engine::seed::spec::LoadedContinuityAssets;
use tearleads_engine::sync::document_link_set::{DocumentLinkSetOp, mutate_document_link_set};
use tearleads_engine::sync::document_write::random_uuid_v4;
use tearleads_engine::sync::http::SyncHttpClient;
use tearleads_engine::sync::tail_settlement::reconstruct_document_from_storage;
use tearleads_engine::sync::{DocumentSyncPassOutcome, DocumentSyncPrefetchOptions, RecordWriter};
use tearleads_host::account_store::NativeAccountStore;
use tearleads_host::targets::TargetName;

use crate::cmd_seed_external_shares::provision_external_shares_online;
use crate::error::CliError;
use crate::io_ctx::{CliIo, DerivedIdentity, HttpPortFactory};
use crate::online_sync_keys::DOCUMENTS_APP_KIND;
use crate::online_sync_lanes::CliSyncPorts;
use crate::seed_assets::FsSeedAssetSource;
use crate::sync_transfer::PersonalAccountContext;
use crate::trace::Tracer;

/// Summary of schema-v9 post-seed enhancements applied during `tearleads seed`.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub(crate) struct SeedV9Report {
    pub(crate) links_created: usize,
    pub(crate) primary_docs_set: usize,
    pub(crate) external_share_folders: usize,
    pub(crate) external_share_grants: usize,
}

/// Parameters for [`apply_online_v9_enhancements`].
pub(crate) struct SeedV9Params<'a> {
    pub(crate) target: TargetName,
    pub(crate) api_origin: &'a str,
    pub(crate) derived: &'a DerivedIdentity,
    pub(crate) roster: bool,
    pub(crate) accept_terms: bool,
    pub(crate) now_iso: &'a str,
    pub(crate) reference_date: &'a str,
    pub(crate) assets: &'a LoadedContinuityAssets,
    pub(crate) folders_spec: &'a [ContinuityFolder],
}

/// Mutable store, client, RNG, account, and asset source for [`apply_online_v9_enhancements`].
pub(crate) struct V9EnhancementClients<
    'a,
    'b,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
    R: RngPort,
> {
    pub(crate) store: &'a mut NativeAccountStore,
    pub(crate) client: &'a mut SyncHttpClient<'b, H, K>,
    pub(crate) rng: &'a mut R,
    pub(crate) account: &'a mut PersonalAccountContext,
    pub(crate) asset_source: &'a mut FsSeedAssetSource,
}

/// Applies all schema-v9 online enhancements cleanly and idempotently.
pub(crate) fn apply_online_v9_enhancements<H, K, R, F, I>(
    clients: &mut V9EnhancementClients<'_, '_, H, K, R>,
    seed_report: &SeedContinuityOnlineReport,
    http_factory: &F,
    params: &SeedV9Params<'_>,
    tracer: &Tracer,
    io: &mut I,
) -> Result<SeedV9Report, CliError>
where
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
    R: RngPort,
    F: HttpPortFactory,
    I: CliIo,
{
    let mut report = SeedV9Report::default();

    if let Some(ref org_name) = params.assets.spec.organization_name {
        let _ = tracer.span("set organization profile name", || {
            rename_organization_profile_online(
                clients.store,
                clients.client,
                clients.rng,
                clients.account,
                org_name,
                params.now_iso,
            )
        })?;
    }

    let maps = FolderLinkMaps {
        folder_ids_by_path: &seed_report.seeded_folder_ids_by_path,
        doc_ids_by_sym_id: &seed_report.seeded_document_ids_by_symbolic_id,
        now_iso: params.now_iso,
    };
    tracer.span("apply folder links and primary documents", || {
        apply_folder_links_and_primary_docs_online(
            clients,
            params.folders_spec,
            "",
            &maps,
            &mut report,
        )
    })?;

    if params.roster && !params.assets.spec.external_shares.is_empty() {
        provision_external_shares_online(
            clients.account,
            http_factory,
            params,
            clients.asset_source,
            tracer,
            io,
            &mut report,
        )?;
    }

    Ok(report)
}

/// Renames `account`'s personal `organization_profile` document to `desired_name`
/// if its current `name` field is blank or still the default `"Personal Org"`.
pub(crate) fn rename_organization_profile_online<H, K, R>(
    store: &mut NativeAccountStore,
    client: &mut SyncHttpClient<'_, H, K>,
    rng: &mut R,
    account: &mut PersonalAccountContext,
    desired_name: &str,
    now_iso: &str,
) -> Result<bool, CliError>
where
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
    R: RngPort,
{
    let trimmed = desired_name.trim();
    if trimmed.is_empty() {
        return Ok(false);
    }
    let crypto = PureRustBulkCrypto;
    let preferred_local_id = format!("org-profile:{}", account.author.organization_id);
    let document_id = derive_stable_document_id(&preferred_local_id);
    let local_id = find_document_by_server_id(store.db_mut(), DOCUMENTS_APP_KIND, &document_id)?
        .map_or(preferred_local_id, |d| d.local_id);
    if matches!(
        account.sync.pull_single_document(
            &mut CliSyncPorts::new(store.db_mut(), client, &crypto, rng),
            &local_id,
            &document_id,
            now_iso,
        )?,
        DocumentSyncPassOutcome::TerminallyPurged
    ) {
        return Ok(false);
    }
    let peer_id = account.sync.executor.peer_id_for_document(
        store.db_mut(),
        DOCUMENTS_APP_KIND,
        &local_id,
    )?;
    let recon =
        reconstruct_document_from_storage(store.db_mut(), DOCUMENTS_APP_KIND, &local_id, peer_id)?;
    let had_queued =
        !list_queued_history_updates(store.db_mut(), DOCUMENTS_APP_KIND, &local_id)?.is_empty();
    let delta_bytes = prepare_org_profile_rename_delta(&recon.doc, trimmed)?;
    if delta_bytes.is_none() && !had_queued {
        return Ok(false);
    }
    if let Some(delta_bytes) = delta_bytes {
        let meta =
            get_import_blob_metadata(&delta_bytes).map_err(|e| CliError::Runtime(e.to_string()))?;
        let update_id = random_uuid_v4(rng)?;
        append_history_updates(
            store.db_mut(),
            &[DocumentHistoryUpdate {
                id: format!("local:{update_id}"),
                app_kind: DOCUMENTS_APP_KIND.to_owned(),
                local_id: local_id.clone(),
                update_data: encode_base64(&delta_bytes),
                created_at: now_iso.to_owned(),
                state: HistoryUpdateState::QueuedLocal {
                    update_id,
                    partial: Some(PartialVersionRange {
                        start_version_vector: meta.partial_start_version_vector,
                        end_version_vector: meta.partial_end_version_vector,
                    }),
                    rekey_count: 0,
                },
            }],
        )?;
    }
    let _ = account.sync.sync_single_document(
        &mut CliSyncPorts::new(store.db_mut(), client, &crypto, rng),
        &local_id,
        &document_id,
        now_iso,
    )?;
    let remaining = list_queued_history_updates(store.db_mut(), DOCUMENTS_APP_KIND, &local_id)?;
    if !remaining.is_empty() {
        return Err(CliError::Runtime(format!(
            "failed to settle organization profile name update for {document_id}"
        )));
    }
    Ok(true)
}

struct FolderLinkMaps<'a> {
    folder_ids_by_path: &'a StringMap<String>,
    doc_ids_by_sym_id: &'a StringMap<String>,
    now_iso: &'a str,
}

fn apply_folder_links_and_primary_docs_online<H, K, R>(
    clients: &mut V9EnhancementClients<'_, '_, H, K, R>,
    folders: &[ContinuityFolder],
    prefix: &str,
    maps: &FolderLinkMaps<'_>,
    report: &mut SeedV9Report,
) -> Result<(), CliError>
where
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
    R: RngPort,
{
    let crypto = PureRustBulkCrypto;
    for (idx, folder) in folders.iter().enumerate() {
        let path_key = format!("{prefix}folder/{idx}");
        let Some(folder_id) = maps.folder_ids_by_path.get(&path_key) else {
            continue;
        };
        for sym_id in &folder.linked_documents {
            let Some(doc_id) = maps.doc_ids_by_sym_id.get(sym_id) else {
                continue;
            };
            // Record the explicit Continuity seed placement in `document_typed_places`
            // so linking a private document (e.g. a contact in Contacts) into a shared
            // folder is authorized by the signed-place guard before wrapping its DEK.
            if let Some(row) =
                find_document_by_server_id(clients.store.db_mut(), DOCUMENTS_APP_KIND, doc_id)?
            {
                let mut chosen = list_document_container_links(clients.store.db_mut(), doc_id)?;
                if !chosen.iter().any(|id| id == folder_id) {
                    chosen.push(folder_id.clone());
                }
                let chosen_refs: Vec<&str> = chosen.iter().map(String::as_str).collect();
                choose_folders(clients.store.db_mut(), &row.local_id, &chosen_refs)?;
            }
            let mut ports = tearleads_engine::sync::MutationPorts::new(
                &mut clients.account.sync.executor,
                clients.store.db_mut(),
                clients.client,
                &crypto,
                clients.rng,
                &mut clients.account.sync.held_citations,
            );
            let outcome = mutate_document_link_set(
                &mut ports,
                doc_id,
                folder_id,
                DocumentLinkSetOp::Link,
                maps.now_iso,
            )?;
            if outcome.mutated {
                report.links_created += 1;
            } else {
                let link_refs: Vec<&str> = outcome
                    .linked_container_ids
                    .iter()
                    .map(String::as_str)
                    .collect();
                replace_document_container_links(
                    clients.store.db_mut(),
                    doc_id,
                    &link_refs,
                    maps.now_iso,
                )?;
            }
        }
        if let Some(ref primary_sym) = folder.primary_document
            && let Some(primary_doc_id) = maps.doc_ids_by_sym_id.get(primary_sym)
            && set_folder_primary_document_online(
                clients.store,
                clients.client,
                clients.rng,
                clients.account,
                folder_id,
                primary_doc_id,
                maps.now_iso,
            )?
        {
            report.primary_docs_set += 1;
        }
        apply_folder_links_and_primary_docs_online(
            clients,
            &folder.folders,
            &format!("{path_key}/"),
            maps,
            report,
        )?;
    }
    Ok(())
}

fn set_folder_primary_document_online<H, K, R>(
    store: &mut NativeAccountStore,
    client: &mut SyncHttpClient<'_, H, K>,
    rng: &mut R,
    account: &mut PersonalAccountContext,
    folder_id: &str,
    primary_doc_id: &str,
    now_iso: &str,
) -> Result<bool, CliError>
where
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
    R: RngPort,
{
    let Some(ctr) = get_container(store.db_mut(), folder_id)? else {
        return Ok(false);
    };
    let Some(meta_doc_id) = ctr.metadata_document_id.as_deref() else {
        return Ok(false);
    };
    let crypto = PureRustBulkCrypto;
    let target = tearleads_engine::sync::coordinator::DocumentSyncTarget::new(
        CONTAINER_METADATA_APP_KIND,
        folder_id,
        meta_doc_id,
        now_iso,
    );
    let _ = account.sync.executor.sync_document_with_prefetch(
        &mut tearleads_engine::sync::coordinator::SyncLanePorts::new(
            store.db_mut(),
            client,
            &crypto,
            rng,
            &mut account.sync.held_citations,
        ),
        target,
        DocumentSyncPrefetchOptions {
            pull_only: true,
            ..DocumentSyncPrefetchOptions::default()
        },
    )?;
    let peer_id = account.sync.executor.peer_id_for_document(
        store.db_mut(),
        CONTAINER_METADATA_APP_KIND,
        folder_id,
    )?;
    let recon = reconstruct_document_from_storage(
        store.db_mut(),
        CONTAINER_METADATA_APP_KIND,
        folder_id,
        peer_id,
    )?;
    let had_queued =
        !list_queued_history_updates(store.db_mut(), CONTAINER_METADATA_APP_KIND, folder_id)?
            .is_empty();
    let map = recon.doc.get_map("container");
    let already_set = matches!(
        map.get("primaryDocumentId"),
        Some(loro::ValueOrContainer::Value(loro::LoroValue::String(ref existing)))
            if !existing.trim().is_empty()
    );
    if already_set && !had_queued {
        return Ok(false);
    }
    if !already_set {
        let writer = RecordWriter {
            peer_id,
            peer_salt: None,
            new_row_salt: None,
        };
        let _ = set_container_primary_document(
            store.db_mut(),
            rng,
            folder_id,
            Some(primary_doc_id),
            &writer,
            now_iso,
        )
        .map_err(|err| {
            CliError::Runtime(format!("set_container_primary_document failed: {err}"))
        })?;
    }
    let _ = account.sync.executor.sync_document_with_prefetch(
        &mut tearleads_engine::sync::coordinator::SyncLanePorts::new(
            store.db_mut(),
            client,
            &crypto,
            rng,
            &mut account.sync.held_citations,
        ),
        target,
        DocumentSyncPrefetchOptions::default(),
    )?;
    let remaining =
        list_queued_history_updates(store.db_mut(), CONTAINER_METADATA_APP_KIND, folder_id)?;
    if !remaining.is_empty() {
        return Err(CliError::Runtime(format!(
            "failed to settle primaryDocumentId update for {folder_id}"
        )));
    }
    Ok(true)
}
