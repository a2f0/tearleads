//! Online account synchronization for `tearleads ls` and `tearleads backup`,
//! composing `tearleads-engine::sync` primitives over [`SyncHttpClient`] and
//! [`NativeAccountStore`].

use std::collections::{BTreeMap, BTreeSet};
use std::time::{Duration, Instant};

use serde_json::Value;
use tearleads_client::ports::{ClockPort, HttpPort, RngPort, StoragePort};
use tearleads_client::repos::containers::{ContainerRecord, get_container};
use tearleads_client::repos::documents::{
    find_document_by_server_id, list_document_projections_in_container,
};
use tearleads_client::repos::watermarks::get_document_lane_revalidation;
use tearleads_engine::blobs::PureRustBulkCrypto;
use tearleads_engine::crdt::derive_peer_id;
use tearleads_engine::sync::containers::crawl_container_document_lane;
use tearleads_engine::sync::http::SyncHttpClient;
use tearleads_engine::sync::projections::{
    query_container_writer_projections, query_document_writer_projections,
};
use tearleads_engine::sync::projections_wire::{
    DecodedContainerProjectionItem, DecodedDocumentProjectionItem,
};
use tearleads_host::account_store::NativeAccountStore;

use crate::error::CliError;
use crate::io_ctx::DerivedIdentity;
use crate::online_sync_attachments::{
    PullContainerMetadataInput, SyncSingleDocInput, pull_container_metadata_doc,
    sync_single_document_projection,
};
use crate::online_sync_containers::{
    crawl_target_container_tree, verify_and_unwrap_container_path,
};
use crate::online_sync_keys::SyncKeyContext;
use crate::online_sync_orgs::{
    OrganizationMembership, fetch_organization_memberships, select_target_organizations,
    sync_principal_and_unwrap,
};
use crate::trace::Tracer;

const DOCUMENTS_APP_KIND: &str = "documents";

// Default overall sync deadline (55 minutes) for large accounts.
const DEFAULT_SYNC_TIMEOUT: Duration = Duration::from_mins(55);

fn check_sync_deadline(deadline: Instant, phase: &str) -> Result<(), CliError> {
    if Instant::now() >= deadline {
        return Err(CliError::Runtime(format!("Timed out {phase}.")));
    }
    Ok(())
}

/// Synchronization depth requested by the caller (`ls` vs `backup`).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum OnlineSyncMode {
    /// Sync organizations, device chain, policies, container tree, and container metadata.
    ContainersOnly,
    /// Full backup sync: containers, metadata, documents, and optionally attachment blobs.
    FullBackup {
        /// Download and hydrate referenced attachment blobs (`false` for `--no-blobs`).
        include_blobs: bool,
    },
}

/// Summary counters returned by [`sync_account_online`].
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub(crate) struct OnlineSyncSummary {
    /// Number of target organizations synced.
    pub(crate) organization_count: usize,
    /// Number of containers in target organizations after discovery.
    pub(crate) container_count: usize,
    /// Number of user documents pulled (`0` in [`OnlineSyncMode::ContainersOnly`]).
    pub(crate) document_count: usize,
    /// Number of attachment blobs hydrated (`0` when `--no-blobs` or containers-only).
    pub(crate) hydrated_blob_count: usize,
    /// Non-personal paused organization IDs skipped automatically.
    pub(crate) skipped_paused_organization_ids: Vec<String>,
}

/// Parameters for [`sync_account_online`].
pub(crate) struct OnlineSyncParams<'a> {
    /// Authenticated user ID from `POST /auth/verify`.
    pub(crate) user_id: &'a str,
    /// Derived identity key pairs.
    pub(crate) derived: &'a DerivedIdentity,
    /// Optional `--org <id>` filter.
    pub(crate) requested_org_id: Option<&'a str>,
    /// Sync depth (`ContainersOnly` for `ls`, `FullBackup` for `backup`).
    pub(crate) mode: OnlineSyncMode,
    /// Current UTC ISO-8601 timestamp.
    pub(crate) now_iso: &'a str,
}

/// Synchronizes account state from the API into `store` with full cryptographic
/// verification (`device_chain`, `principal_sync`, `containers`, `projections`,
/// `document_pull`, and optional `attachments::hydrate`).
///
/// # Errors
/// Returns [`CliError`] on membership, crypto, protocol, HTTP, or storage failure.
pub(crate) fn sync_account_online<H, K, R>(
    store: &mut NativeAccountStore,
    client: &mut SyncHttpClient<'_, H, K>,
    rng: &mut R,
    params: &OnlineSyncParams<'_>,
    tracer: &Tracer,
) -> Result<OnlineSyncSummary, CliError>
where
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
    R: RngPort + ?Sized,
{
    let crypto = PureRustBulkCrypto;
    let deadline = Instant::now() + DEFAULT_SYNC_TIMEOUT;
    let selected = tracer.span("read memberships", || {
        let memberships = fetch_organization_memberships(client)?;
        select_target_organizations(&memberships, params.requested_org_id)
    })?;
    if selected.selected.is_empty() {
        return Ok(OnlineSyncSummary {
            skipped_paused_organization_ids: selected.skipped_paused_organization_ids,
            ..OnlineSyncSummary::default()
        });
    }

    let mut peer_seed = [0_u8; 32];
    rng.fill_bytes(&mut peer_seed)
        .map_err(|e| CliError::Runtime(e.to_string()))?;
    let own_peer_id = derive_peer_id(&peer_seed);

    let (mut keys, target_containers) = sync_bootstrap_and_containers(
        store,
        client,
        rng,
        &BootstrapContainersInput {
            memberships: &selected.selected,
            skipped_paused_org_ids: &selected.skipped_paused_organization_ids,
            params,
            own_peer_id,
            deadline,
        },
        tracer,
    )?;

    let OnlineSyncMode::FullBackup { include_blobs } = params.mode else {
        return Ok(OnlineSyncSummary {
            organization_count: selected.selected.len(),
            container_count: target_containers.len(),
            document_count: 0,
            hydrated_blob_count: 0,
            skipped_paused_organization_ids: selected.skipped_paused_organization_ids,
        });
    };

    check_sync_deadline(deadline, "discovering documents")?;
    let discovered_docs = tracer.span("discover documents", || {
        discover_target_documents(
            store.db_mut(),
            client,
            &target_containers,
            params.now_iso,
            deadline,
        )
    })?;

    check_sync_deadline(deadline, "syncing documents")?;
    let (doc_count, blob_count) = tracer.span("sync documents", || {
        sync_documents_and_attachments(
            &mut keys,
            store,
            client,
            crypto,
            &SyncDocumentsInput {
                discovered: &discovered_docs,
                own_peer_id,
                include_blobs,
                now_iso: params.now_iso,
                deadline,
            },
            tracer,
        )
    })?;

    Ok(OnlineSyncSummary {
        organization_count: selected.selected.len(),
        container_count: target_containers.len(),
        document_count: doc_count,
        hydrated_blob_count: blob_count,
        skipped_paused_organization_ids: selected.skipped_paused_organization_ids,
    })
}

struct BootstrapContainersInput<'a> {
    memberships: &'a [OrganizationMembership],
    skipped_paused_org_ids: &'a [String],
    params: &'a OnlineSyncParams<'a>,
    own_peer_id: u64,
    deadline: Instant,
}

fn sync_bootstrap_and_containers<H, K, R>(
    store: &mut NativeAccountStore,
    client: &mut SyncHttpClient<'_, H, K>,
    rng: &mut R,
    input: &BootstrapContainersInput<'_>,
    tracer: &Tracer,
) -> Result<(SyncKeyContext, Vec<ContainerRecord>), CliError>
where
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
    R: RngPort + ?Sized,
{
    let crypto = PureRustBulkCrypto;
    let target_org_ids: BTreeSet<String> = input
        .memberships
        .iter()
        .map(|m| m.organization_id.clone())
        .collect();
    check_sync_deadline(input.deadline, "syncing device chain")?;
    let mut keys = tracer.span("sync device chain", || {
        SyncKeyContext::bootstrap(
            store.db_mut(),
            client,
            &crypto,
            input.params.derived,
            input.params.user_id,
            input.params.now_iso,
        )
    })?;
    tracer.span("sync principal policies", || {
        for membership in input.memberships {
            check_sync_deadline(input.deadline, "syncing principal policies")?;
            sync_principal_and_unwrap(
                &mut keys,
                store.db_mut(),
                client,
                &membership.organization_id,
                "organization",
                &membership.organization_id,
                input.params.now_iso,
            )?;
        }
        Ok::<(), CliError>(())
    })?;
    check_sync_deadline(input.deadline, "syncing container tree")?;
    let target_containers = tracer.span("sync container tree", || {
        crawl_target_container_tree(
            store.db_mut(),
            client,
            rng,
            &target_org_ids,
            input.skipped_paused_org_ids,
            input.params.now_iso,
        )
    })?;
    check_sync_deadline(input.deadline, "syncing container metadata")?;
    tracer.span("sync container metadata", || {
        sync_container_projections_and_metadata(
            &mut keys,
            store.db_mut(),
            client,
            crypto,
            &SyncContainersMetaInput {
                containers: &target_containers,
                own_peer_id: input.own_peer_id,
                now_iso: input.params.now_iso,
                deadline: input.deadline,
            },
        )
    })?;
    Ok((keys, target_containers))
}

struct SyncContainersMetaInput<'a> {
    containers: &'a [ContainerRecord],
    own_peer_id: u64,
    now_iso: &'a str,
    deadline: Instant,
}

fn sync_container_projections_and_metadata<S, H, K>(
    keys: &mut SyncKeyContext,
    storage: &mut S,
    client: &mut SyncHttpClient<'_, H, K>,
    crypto: PureRustBulkCrypto,
    input: &SyncContainersMetaInput<'_>,
) -> Result<(), CliError>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
{
    if input.containers.is_empty() {
        return Ok(());
    }
    let ids: Vec<String> = input.containers.iter().map(|c| c.id.clone()).collect();
    let batch = query_container_writer_projections(client, &ids, true, &mut keys.held_citations)?;
    for item in batch.results {
        check_sync_deadline(input.deadline, "syncing container metadata")?;
        let (container_id, projection, metadata_document, metadata_document_failure) = match item {
            DecodedContainerProjectionItem::Projection {
                container_id,
                projection,
                metadata_document,
                metadata_document_failure,
            } => (
                container_id,
                projection,
                metadata_document,
                metadata_document_failure,
            ),
            DecodedContainerProjectionItem::Failure {
                container_id,
                failure,
            } => {
                return Err(CliError::Runtime(format!(
                    "failed to load container projection for {container_id} (HTTP {}): {}",
                    failure.status, failure.error
                )));
            }
        };
        if let Some(failure) = metadata_document_failure {
            return Err(CliError::Runtime(format!(
                "failed to load container metadata projection for {container_id} (HTTP {}): {}",
                failure.status, failure.error
            )));
        }
        let verified_path = verify_and_unwrap_container_path(
            keys,
            storage,
            client,
            &crypto,
            &projection,
            input.now_iso,
        )?;
        if let Some(meta_doc) = metadata_document
            && let Some(mut ctr) = get_container(storage, &container_id)?
            && let Some(meta_doc_id) = meta_doc
                .get("documentId")
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty())
        {
            pull_container_metadata_doc(
                keys,
                storage,
                client,
                crypto,
                &mut ctr,
                &PullContainerMetadataInput {
                    meta_doc_id,
                    meta_doc: &meta_doc,
                    container_projection: &projection,
                    verified_paths: &[verified_path],
                    own_peer_id: input.own_peer_id,
                    now_iso: input.now_iso,
                },
            )?;
        }
    }
    Ok(())
}

struct DiscoveredDocRef {
    local_key: String,
    container: String,
    organization: String,
}

fn discover_target_documents<S, H, K>(
    storage: &mut S,
    client: &mut SyncHttpClient<'_, H, K>,
    containers: &[ContainerRecord],
    now_iso: &str,
    deadline: Instant,
) -> Result<BTreeMap<String, DiscoveredDocRef>, CliError>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
{
    let mut docs: BTreeMap<String, DiscoveredDocRef> = BTreeMap::new();
    for ctr in containers {
        check_sync_deadline(deadline, "discovering documents")?;
        let rev = get_document_lane_revalidation(storage, &ctr.id)?.map(|r| r.revision);
        let outcome = crawl_container_document_lane(
            storage,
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
        for doc_id in outcome.discovered_document_ids {
            let local_id = find_document_by_server_id(storage, DOCUMENTS_APP_KIND, &doc_id)?
                .map_or_else(|| doc_id.clone(), |d| d.local_id);
            let _ = docs.entry(doc_id).or_insert(DiscoveredDocRef {
                local_key: local_id,
                container: ctr.id.clone(),
                organization: ctr.organization_id.clone(),
            });
        }
        for proj in list_document_projections_in_container(storage, &ctr.id)? {
            if let Some(doc_id) = proj.document_id {
                let _ = docs.entry(doc_id).or_insert(DiscoveredDocRef {
                    local_key: proj.local_id,
                    container: ctr.id.clone(),
                    organization: ctr.organization_id.clone(),
                });
            }
        }
    }
    Ok(docs)
}

struct SyncDocumentsInput<'a> {
    discovered: &'a BTreeMap<String, DiscoveredDocRef>,
    own_peer_id: u64,
    include_blobs: bool,
    now_iso: &'a str,
    deadline: Instant,
}

fn sync_documents_and_attachments<H, K>(
    keys: &mut SyncKeyContext,
    store: &mut NativeAccountStore,
    client: &mut SyncHttpClient<'_, H, K>,
    crypto: PureRustBulkCrypto,
    input: &SyncDocumentsInput<'_>,
    tracer: &Tracer,
) -> Result<(usize, usize), CliError>
where
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
{
    if input.discovered.is_empty() {
        return Ok((0, 0));
    }
    let doc_ids: Vec<String> = input.discovered.keys().cloned().collect();
    let batch = query_document_writer_projections(client, &doc_ids, &mut keys.held_citations)?;
    let mut synced_docs = 0_usize;
    let mut hydrated_blobs = 0_usize;

    for item in batch.results {
        check_sync_deadline(input.deadline, "syncing documents")?;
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
        let Some(doc_ref) = input.discovered.get(&document_id) else {
            return Err(CliError::Runtime(format!(
                "unexpected document projection {document_id} not in requested batch"
            )));
        };
        synced_docs += 1;
        hydrated_blobs += sync_single_document_projection(
            keys,
            store,
            client,
            crypto,
            &SyncSingleDocInput {
                app_kind: DOCUMENTS_APP_KIND,
                local_id: &doc_ref.local_key,
                document_id: &document_id,
                organization_id: &doc_ref.organization,
                primary_container_id: &doc_ref.container,
                own_peer_id: input.own_peer_id,
                projection: &projection,
                include_blobs: input.include_blobs,
                now_iso: input.now_iso,
                doc_index: synced_docs,
            },
            tracer,
        )?;
    }
    if synced_docs != input.discovered.len() {
        return Err(CliError::Runtime(format!(
            "document projection batch returned {synced_docs} of {} requested documents",
            input.discovered.len()
        )));
    }
    Ok((synced_docs, hydrated_blobs))
}
