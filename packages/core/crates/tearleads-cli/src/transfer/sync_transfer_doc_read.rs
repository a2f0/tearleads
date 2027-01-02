//! Subtree document discovery, verified sync pull, and projection snapshot
//! reader shared by `export-matrix-secrets` and `export-keepass`.

use std::collections::BTreeMap;

use tearleads_client::ports::{ClockPort, HttpPort, RngPort};
use tearleads_client::projectors::project_document_state;
use tearleads_client::repos::checkpoints::get_document_purge_checkpoint;
use tearleads_client::repos::containers::ContainerRecord;
use tearleads_client::repos::documents::{
    find_document_by_server_id, list_document_projections_in_container,
};
use tearleads_client::repos::watermarks::get_document_lane_revalidation;
use tearleads_engine::blobs::PureRustBulkCrypto;
use tearleads_engine::crdt::document_shape::{
    list_document_attachments, list_document_rows, read_document_kind, read_document_text,
    read_raw_structured_fields, to_projector_rows,
};
use tearleads_engine::sync::containers::crawl_container_document_lane;
use tearleads_engine::sync::http::SyncHttpClient;
use tearleads_engine::sync::tail_settlement::reconstruct_document_from_storage;
use tearleads_host::account_store::NativeAccountStore;

use crate::error::CliError;
use crate::online_sync_doc_lanes::{CliStorePorts, DocumentBatchRun};
use crate::online_sync_keys::DOCUMENTS_APP_KIND;
use crate::online_sync_lanes::DocumentBatchSyncOptions;
use crate::store_session::StoreSession;
use crate::sync_transfer::{
    PersonalAccountContext, api_label, collect_export_subtree, resolve_personal_account,
    select_export_folder,
};
use crate::trace::Tracer;

type DiscoveredDocMap = BTreeMap<String, String>;

/// Projected snapshot of a pulled server document used by `export-*`.
#[derive(Clone, PartialEq, Eq)]
pub(crate) struct PulledDocumentSnapshot {
    /// Server document UUID.
    pub(crate) document_id: String,
    /// Stored document kind (`env_file`, `passcode`, `note`, ...).
    pub(crate) kind: String,
    /// Projected display title.
    pub(crate) title: String,
    /// Projected structured string fields.
    pub(crate) fields: BTreeMap<String, String>,
    /// Ordered row maps.
    pub(crate) rows: Vec<BTreeMap<String, String>>,
    /// Number of attachments recorded on the document.
    pub(crate) attachment_count: usize,
}

tearleads_core::debug_fields! { |it| PulledDocumentSnapshot {
    document_id, kind, title, fields_count = it.fields.len(), rows_count = it.rows.len(),
    attachment_count
} }

/// A folder to export, with everything in it.
pub(crate) struct ExportedFolder {
    pub(crate) id: String,
    pub(crate) name: String,
    /// The folder itself and then every folder under it, parents first.
    pub(crate) subtree: Vec<ContainerRecord>,
    /// The documents in each of those folders, by folder id.
    pub(crate) documents: BTreeMap<String, Vec<PulledDocumentSnapshot>>,
}

impl ExportedFolder {
    /// Turns the folder and everything under it into what an export writes.
    ///
    /// `convert` gets every folder, parents first, with its path below the exported folder and
    /// its documents. What it makes of the folders under it goes into `subfolders`.
    ///
    /// # Errors
    /// Returns [`CliError::Runtime`] if there is no folder to export.
    pub(crate) fn convert<T>(
        &self,
        mut convert: impl FnMut(&ContainerRecord, &str, &[PulledDocumentSnapshot]) -> T,
        subfolders: fn(&mut T) -> &mut Vec<T>,
    ) -> Result<T, CliError> {
        let top = self
            .subtree
            .first()
            .ok_or_else(|| CliError::Runtime("The export has no folder.".to_owned()))?;
        Ok(self.convert_folder(top, "", &mut convert, subfolders))
    }

    fn convert_folder<T>(
        &self,
        folder: &ContainerRecord,
        path: &str,
        convert: &mut impl FnMut(&ContainerRecord, &str, &[PulledDocumentSnapshot]) -> T,
        subfolders: fn(&mut T) -> &mut Vec<T>,
    ) -> T {
        let documents = self
            .documents
            .get(&folder.id)
            .map_or(&[][..], Vec::as_slice);
        let mut converted = convert(folder, path, documents);
        for child in &self.subtree {
            if child.parent_id.as_deref() == Some(folder.id.as_str()) {
                let child_path = path_below(path, child.display_name.as_deref().unwrap_or(""));
                let below = self.convert_folder(child, &child_path, convert, subfolders);
                subfolders(&mut converted).push(below);
            }
        }
        converted
    }
}

/// The path of `name` in the folder at `path`, which is empty for the exported folder.
pub(crate) fn path_below(path: &str, name: &str) -> String {
    if path.is_empty() {
        name.to_owned()
    } else {
        format!("{path}/{name}")
    }
}

/// Reads the folder that `selector` names, or has as its id, for `command_name`.
///
/// # Errors
/// Returns [`CliError`] if the folder cannot be selected or a document cannot be read.
pub(crate) fn read_export_folder<H, K, R>(
    store: &mut NativeAccountStore,
    client: &mut SyncHttpClient<'_, H, K>,
    rng: &mut R,
    session: &StoreSession<'_>,
    command_name: &str,
    selector: &str,
) -> Result<ExportedFolder, CliError>
where
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
    R: RngPort + ?Sized,
{
    let (now_iso, tracer) = (session.now_iso, session.tracer);
    let params = session.account_params(command_name);
    let mut account = resolve_personal_account(store, client, rng, params, tracer)?;
    let top = select_export_folder(
        &account.containers,
        &account.root_id,
        &account.metadata_ready_ids,
        selector,
        &api_label(session.global),
    )?;
    let (id, name) = (top.id.clone(), top.display_name.clone().unwrap_or_default());
    let subtree: Vec<ContainerRecord> =
        collect_export_subtree(&account.containers, top, &account.metadata_ready_ids)?
            .into_iter()
            .cloned()
            .collect();
    let documents =
        read_subtree_documents(&mut account, store, client, rng, &subtree, now_iso, tracer)?;
    Ok(ExportedFolder {
        id,
        name,
        subtree,
        documents,
    })
}

/// Discovers and pulls every document across `subtree`, returning projected
/// snapshots keyed by container ID (deduplicating repeated listings per folder
/// and pulling each unique document once without fetching blobs).
pub(crate) fn read_subtree_documents<H, K, R>(
    account: &mut PersonalAccountContext,
    store: &mut NativeAccountStore,
    client: &mut SyncHttpClient<'_, H, K>,
    rng: &mut R,
    subtree: &[ContainerRecord],
    now_iso: &str,
    tracer: &Tracer,
) -> Result<BTreeMap<String, Vec<PulledDocumentSnapshot>>, CliError>
where
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
    R: RngPort + ?Sized,
{
    let (folder_doc_ids, unique_docs) = tracer.span("discover documents", || {
        discover_subtree_document_ids(store, client, rng, subtree, now_iso)
    })?;
    let pulled = pull_unique_documents(account, store, client, rng, &unique_docs, now_iso, tracer)?;
    let mut by_folder = BTreeMap::new();
    for (folder_id, doc_ids) in folder_doc_ids {
        let docs: Vec<PulledDocumentSnapshot> = doc_ids
            .iter()
            .filter_map(|id| pulled.get(id).cloned())
            .collect();
        let _ = by_folder.insert(folder_id, docs);
    }
    Ok(by_folder)
}

fn discover_subtree_document_ids<H, K, R>(
    store: &mut NativeAccountStore,
    client: &mut SyncHttpClient<'_, H, K>,
    rng: &mut R,
    subtree: &[ContainerRecord],
    now_iso: &str,
) -> Result<(BTreeMap<String, Vec<String>>, DiscoveredDocMap), CliError>
where
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
    R: RngPort + ?Sized,
{
    let mut folder_doc_ids: BTreeMap<String, Vec<String>> = BTreeMap::new();
    let mut unique_docs: DiscoveredDocMap = BTreeMap::new();
    for ctr in subtree {
        let rev = get_document_lane_revalidation(store.db_mut(), &ctr.id)?.map(|r| r.revision);
        let outcome = crawl_container_document_lane(
            store.db_mut(),
            rng,
            client,
            &ctr.id,
            DOCUMENTS_APP_KIND,
            rev.as_deref(),
            now_iso,
        )?;
        if let Some(failure) = outcome.lane_failure {
            return Err(CliError::Runtime(format!(
                "failed to discover documents in container {} (HTTP {}): {}",
                ctr.id, failure.status, failure.error
            )));
        }
        let mut ids = Vec::new();
        for doc_id in outcome.discovered_document_ids {
            if !ids.contains(&doc_id) {
                ids.push(doc_id.clone());
            }
            let local_id = find_document_by_server_id(store.db_mut(), DOCUMENTS_APP_KIND, &doc_id)?
                .map_or_else(|| doc_id.clone(), |d| d.local_id);
            let _ = unique_docs.entry(doc_id).or_insert(local_id);
        }
        for proj in list_document_projections_in_container(store.db_mut(), &ctr.id)? {
            if let Some(doc_id) = proj.document_id {
                if !ids.contains(&doc_id) {
                    ids.push(doc_id.clone());
                }
                let _ = unique_docs.entry(doc_id).or_insert(proj.local_id);
            }
        }
        let _ = folder_doc_ids.insert(ctr.id.clone(), ids);
    }
    Ok((folder_doc_ids, unique_docs))
}

fn pull_unique_documents<H, K, R>(
    account: &mut PersonalAccountContext,
    store: &mut NativeAccountStore,
    client: &mut SyncHttpClient<'_, H, K>,
    rng: &mut R,
    unique_docs: &DiscoveredDocMap,
    now_iso: &str,
    tracer: &Tracer,
) -> Result<BTreeMap<String, PulledDocumentSnapshot>, CliError>
where
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
    R: RngPort + ?Sized,
{
    let mut pulled = BTreeMap::new();
    if unique_docs.is_empty() {
        return Ok(pulled);
    }
    let targets: Vec<(String, String)> = unique_docs
        .iter()
        .map(|(doc_id, local_id)| (local_id.clone(), doc_id.clone()))
        .collect();
    let crypto = PureRustBulkCrypto;
    let run = DocumentBatchRun {
        options: DocumentBatchSyncOptions {
            attachments: crate::online_sync_lanes::BatchAttachmentMode::None,
            ignore_missing: false,
            pull_only: true,
        },
        now_iso,
        deadline: None,
        tracer,
    };
    let _ = tracer.span("read documents", || {
        let mut ports = CliStorePorts::new(store, client, &crypto, rng);
        account
            .sync
            .sync_documents_batch(&mut ports, &targets, &run)
    })?;
    for (doc_id, local_id) in unique_docs {
        if get_document_purge_checkpoint(store.db_mut(), doc_id)?.is_some() {
            continue;
        }
        let snapshot = snapshot_from_storage(store, local_id, doc_id, account.own_peer_id)?;
        let _ = pulled.insert(doc_id.clone(), snapshot);
    }
    Ok(pulled)
}

fn snapshot_from_storage(
    store: &mut NativeAccountStore,
    local_id: &str,
    document_id: &str,
    own_peer_id: u64,
) -> Result<PulledDocumentSnapshot, CliError> {
    let recon = reconstruct_document_from_storage(
        store.db_mut(),
        DOCUMENTS_APP_KIND,
        local_id,
        own_peer_id,
    )?;
    let kind = read_document_kind(&recon.doc);
    let text = read_document_text(&recon.doc);
    let raw_fields = read_raw_structured_fields(&recon.doc);
    let doc_rows = list_document_rows(&recon.doc);
    let attachment_count = list_document_attachments(&recon.doc).len();
    let projected =
        project_document_state(&kind, &text, &raw_fields, &to_projector_rows(&doc_rows));
    let rows = doc_rows
        .into_iter()
        .map(|r| r.fields.into_iter().collect())
        .collect();
    Ok(PulledDocumentSnapshot {
        document_id: document_id.to_owned(),
        kind: projected.document_kind,
        title: projected.title,
        fields: projected.structured_fields.into_iter().collect(),
        rows,
        attachment_count,
    })
}
