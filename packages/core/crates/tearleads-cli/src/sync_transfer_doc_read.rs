//! Subtree document discovery, verified sync pull, and projection snapshot
//! reader shared by `export-matrix-secrets` and `export-keepass`.

use std::collections::BTreeMap;
use std::fmt;

use tearleads_client::ports::{ClockPort, HttpPort};
use tearleads_client::projectors::project_document_state;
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
use tearleads_engine::sync::projections::query_document_writer_projections;
use tearleads_engine::sync::projections_wire::DecodedDocumentProjectionItem;
use tearleads_engine::sync::tail_settlement::reconstruct_document_from_storage;
use tearleads_host::account_store::NativeAccountStore;

use crate::error::CliError;
use crate::online_sync_attachments::{SyncSingleDocInput, sync_single_document_projection};
use crate::sync_transfer::PersonalAccountContext;
use crate::trace::Tracer;

const DOCUMENTS_APP_KIND: &str = "documents";

type DiscoveredDocMap = BTreeMap<String, (String, String, String)>;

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

impl fmt::Debug for PulledDocumentSnapshot {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("PulledDocumentSnapshot")
            .field("document_id", &self.document_id)
            .field("kind", &self.kind)
            .field("title", &self.title)
            .field("fields_count", &self.fields.len())
            .field("rows_count", &self.rows.len())
            .field("attachment_count", &self.attachment_count)
            .finish()
    }
}

/// Discovers and pulls every document across `subtree`, returning projected
/// snapshots keyed by container ID (deduplicating repeated listings per folder
/// and pulling each unique document once without fetching blobs).
pub(crate) fn read_subtree_documents<H, K>(
    account: &mut PersonalAccountContext,
    store: &mut NativeAccountStore,
    client: &mut SyncHttpClient<'_, H, K>,
    subtree: &[&ContainerRecord],
    now_iso: &str,
    tracer: &Tracer,
) -> Result<BTreeMap<String, Vec<PulledDocumentSnapshot>>, CliError>
where
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
{
    let (folder_doc_ids, unique_docs) = tracer.span("discover documents", || {
        discover_subtree_document_ids(store, client, subtree, now_iso)
    })?;
    let pulled = pull_unique_documents(account, store, client, &unique_docs, now_iso, tracer)?;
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

fn discover_subtree_document_ids<H, K>(
    store: &mut NativeAccountStore,
    client: &mut SyncHttpClient<'_, H, K>,
    subtree: &[&ContainerRecord],
    now_iso: &str,
) -> Result<(BTreeMap<String, Vec<String>>, DiscoveredDocMap), CliError>
where
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
{
    let mut folder_doc_ids: BTreeMap<String, Vec<String>> = BTreeMap::new();
    let mut unique_docs: DiscoveredDocMap = BTreeMap::new();
    for ctr in subtree {
        let rev = get_document_lane_revalidation(store.db_mut(), &ctr.id)?.map(|r| r.revision);
        let outcome = crawl_container_document_lane(
            store.db_mut(),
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
            let _ = unique_docs.entry(doc_id).or_insert((
                local_id,
                ctr.id.clone(),
                ctr.organization_id.clone(),
            ));
        }
        for proj in list_document_projections_in_container(store.db_mut(), &ctr.id)? {
            if let Some(doc_id) = proj.document_id {
                if !ids.contains(&doc_id) {
                    ids.push(doc_id.clone());
                }
                let _ = unique_docs.entry(doc_id).or_insert((
                    proj.local_id,
                    ctr.id.clone(),
                    ctr.organization_id.clone(),
                ));
            }
        }
        let _ = folder_doc_ids.insert(ctr.id.clone(), ids);
    }
    Ok((folder_doc_ids, unique_docs))
}

fn pull_unique_documents<H, K>(
    account: &mut PersonalAccountContext,
    store: &mut NativeAccountStore,
    client: &mut SyncHttpClient<'_, H, K>,
    unique_docs: &DiscoveredDocMap,
    now_iso: &str,
    tracer: &Tracer,
) -> Result<BTreeMap<String, PulledDocumentSnapshot>, CliError>
where
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
{
    let mut pulled = BTreeMap::new();
    if unique_docs.is_empty() {
        return Ok(pulled);
    }
    let doc_ids: Vec<String> = unique_docs.keys().cloned().collect();
    let batch =
        query_document_writer_projections(client, &doc_ids, &mut account.keys.held_citations)?;
    let crypto = PureRustBulkCrypto;
    for (idx, item) in batch.results.into_iter().enumerate() {
        let (document_id, projection) = match item {
            DecodedDocumentProjectionItem::Projection {
                document_id,
                projection,
            } => (document_id, projection),
            DecodedDocumentProjectionItem::Failure {
                document_id,
                failure,
            } => {
                return Err(CliError::Runtime(format!(
                    "failed to load document projection for {document_id} (HTTP {}): {}",
                    failure.status, failure.error
                )));
            }
        };
        let Some((local_id, primary_cid, org_id)) = unique_docs.get(&document_id) else {
            return Err(CliError::Runtime(format!(
                "unexpected document projection {document_id} not in requested batch"
            )));
        };
        let doc_ordinal = idx + 1;
        let snapshot = tracer.span(&format!("read document {doc_ordinal}"), || {
            let _ = sync_single_document_projection(
                &mut account.keys,
                store,
                client,
                crypto,
                &SyncSingleDocInput {
                    app_kind: DOCUMENTS_APP_KIND,
                    local_id,
                    document_id: &document_id,
                    organization_id: org_id,
                    primary_container_id: primary_cid,
                    own_peer_id: account.own_peer_id,
                    projection: &projection,
                    include_blobs: false,
                    now_iso,
                    doc_index: doc_ordinal,
                },
                tracer,
            )?;
            snapshot_from_storage(store, local_id, &document_id, account.own_peer_id)
        })?;
        let _ = pulled.insert(document_id, snapshot);
    }
    if pulled.len() != unique_docs.len() {
        return Err(CliError::Runtime(format!(
            "document projection batch returned {} of {} requested documents",
            pulled.len(),
            unique_docs.len()
        )));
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
    let rows = doc_rows.into_iter().map(|r| r.fields).collect();
    Ok(PulledDocumentSnapshot {
        document_id: document_id.to_owned(),
        kind: projected.document_kind,
        title: projected.title,
        fields: projected.structured_fields,
        rows,
        attachment_count,
    })
}
