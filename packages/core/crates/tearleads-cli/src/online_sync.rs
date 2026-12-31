//! Online account synchronization for `tearleads ls` and `tearleads backup`,
//! driving [`tearleads_engine::sync::executor::DefaultSyncLaneExecutor`] over
//! [`SyncHttpClient`] and [`NativeAccountStore`].

use std::collections::{BTreeMap, BTreeSet};
use std::time::{Duration, Instant};

use tearleads_client::ports::{ClockPort, HttpPort, RngPort, StoragePort};
use tearleads_client::repos::containers::ContainerRecord;
use tearleads_client::repos::documents::{
    find_document_by_server_id, list_document_projections_in_container,
};
use tearleads_client::repos::watermarks::get_document_lane_revalidation;
use tearleads_engine::blobs::PureRustBulkCrypto;
use tearleads_engine::crdt::derive_peer_id;
use tearleads_engine::sync::containers::crawl_container_document_lane;
use tearleads_engine::sync::http::SyncHttpClient;
use tearleads_host::account_store::NativeAccountStore;

use crate::error::CliError;
use crate::io_ctx::DerivedIdentity;
use crate::online_sync_containers::crawl_target_container_tree_with_refusals;
use crate::online_sync_doc_lanes::{CliStorePorts, DocumentBatchRun};
use crate::online_sync_keys::{BootstrapSessionParams, CliSyncSession, DOCUMENTS_APP_KIND};
use crate::online_sync_lanes::{BatchAttachmentMode, CliSyncPorts, DocumentBatchSyncOptions};
use crate::online_sync_orgs::{
    OrganizationMembership, PrincipalSyncTarget, fetch_organization_memberships,
    select_target_organizations, sync_principal_and_unwrap_with_refusals,
};
use crate::online_sync_refusals::{
    RefusedItemKind, RefusedSyncItem, cli_err_is_item_refusal, is_item_verification_refusal,
    normalize_refused_items, prune_unverified_docs_in_container,
    prune_unverified_refused_containers, prune_unverified_refused_documents,
};
use crate::trace::Tracer;

// Default overall sync deadline (55 minutes) for large accounts.
const DEFAULT_SYNC_TIMEOUT: Duration = Duration::from_mins(55);

pub(crate) fn check_deadline(deadline: Option<Instant>, phase: &str) -> Result<(), CliError> {
    if deadline.is_some_and(|d| Instant::now() >= d) {
        return Err(CliError::Runtime(format!("Timed out {phase}.")));
    }
    Ok(())
}

/// Synchronization depth requested by the caller (`ls` vs `backup`).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum OnlineSyncMode {
    /// Sync organizations, device chain, policies, container tree, and container metadata.
    ContainersOnly,
    /// Full backup sync (fail-closed): containers, metadata, documents, and optionally blobs.
    FullBackup {
        /// Download and hydrate referenced attachment blobs (`false` for `--no-blobs`).
        include_blobs: bool,
    },
    /// Resilient backup sync: continues past per-item cryptographic/integrity refusals,
    /// backing up everything that passes verification and reporting every refused item.
    PartialBackup {
        /// Download and hydrate referenced attachment blobs (`false` for `--no-blobs`).
        include_blobs: bool,
    },
    /// Provenance sync (fail-closed): containers, metadata, documents, and
    /// cryptographically verified attachment binding metadata without blob downloads.
    ProvenanceMetadata,
}

impl OnlineSyncMode {
    const fn continue_on_refusal(self) -> bool {
        matches!(self, Self::PartialBackup { .. })
    }

    const fn document_attachment_mode(self) -> Option<BatchAttachmentMode> {
        match self {
            Self::ContainersOnly => None,
            Self::FullBackup {
                include_blobs: true,
            }
            | Self::PartialBackup {
                include_blobs: true,
            } => Some(BatchAttachmentMode::DownloadBlobs),
            Self::FullBackup {
                include_blobs: false,
            }
            | Self::PartialBackup {
                include_blobs: false,
            } => Some(BatchAttachmentMode::None),
            Self::ProvenanceMetadata => Some(BatchAttachmentMode::MetadataOnly),
        }
    }
}

/// Summary counters returned by [`sync_account_online`].
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub(crate) struct OnlineSyncSummary {
    /// Number of target organizations synced.
    pub(crate) organization_count: usize,
    /// Number of containers in target organizations after verification.
    pub(crate) container_count: usize,
    /// Number of user documents pulled (`0` in [`OnlineSyncMode::ContainersOnly`]).
    pub(crate) document_count: usize,
    /// Number of attachment blobs hydrated (`0` when `--no-blobs` or containers-only).
    pub(crate) hydrated_blob_count: usize,
    /// Non-personal paused organization IDs skipped automatically.
    pub(crate) skipped_paused_organization_ids: Vec<String>,
    /// Organizations, folders, documents, or attachments skipped due to verification refusals.
    pub(crate) refused_items: Vec<RefusedSyncItem>,
}

/// Parameters for [`sync_account_online`].
pub(crate) struct OnlineSyncParams<'a> {
    /// Authenticated user ID from `POST /auth/verify`.
    pub(crate) user_id: &'a str,
    /// Derived identity key pairs.
    pub(crate) derived: &'a DerivedIdentity,
    /// Optional `--org <id>` filter.
    pub(crate) requested_org_id: Option<&'a str>,
    /// Sync depth (`ContainersOnly` for `ls`, `FullBackup` for fail-closed callers
    /// such as `seed-sync-refusals`, `PartialBackup` for `backup`).
    pub(crate) mode: OnlineSyncMode,
    /// Current UTC ISO-8601 timestamp.
    pub(crate) now_iso: &'a str,
}

/// Synchronizes account state from the API into `store` through the shared
/// [`tearleads_engine::sync::executor::DefaultSyncLaneExecutor`] runtime.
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
    let deadline = Some(Instant::now() + DEFAULT_SYNC_TIMEOUT);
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

    let continue_on_refusal = params.mode.continue_on_refusal();
    let mut bootstrap = sync_bootstrap_and_containers(
        store,
        client,
        rng,
        &BootstrapContainersInput {
            memberships: &selected.selected,
            skipped_paused_org_ids: &selected.skipped_paused_organization_ids,
            params,
            own_peer_id,
            deadline,
            continue_on_refusal,
        },
        tracer,
    )?;

    let Some(attachments) = params.mode.document_attachment_mode() else {
        return Ok(OnlineSyncSummary {
            organization_count: bootstrap.synced_org_ids.len(),
            container_count: bootstrap.verified_containers.len(),
            skipped_paused_organization_ids: selected.skipped_paused_organization_ids,
            refused_items: normalize_refused_items(bootstrap.refused_items),
            ..OnlineSyncSummary::default()
        });
    };

    check_deadline(deadline, "checking recorded deletions")?;
    let (session, org_ids) = (&mut bootstrap.session, &bootstrap.synced_org_ids);
    tracer.span("check recorded deletions", || {
        session.check_doubtful_deletions(store.db_mut(), client, rng, org_ids, params.now_iso)
    })?;

    check_deadline(deadline, "discovering documents")?;
    let discovered = tracer.span("discover documents", || {
        discover_target_documents(
            store.db_mut(),
            rng,
            client,
            &bootstrap.verified_containers,
            params.now_iso,
            deadline,
            continue_on_refusal,
        )
    })?;

    check_deadline(deadline, "syncing documents")?;
    let targets: Vec<(String, String)> = discovered
        .docs
        .into_iter()
        .map(|(doc_id, local_id)| (local_id, doc_id))
        .collect();
    let doc_out = tracer.span("sync documents", || {
        let mut ports = CliStorePorts::new(store, client, &crypto, rng);
        let run = DocumentBatchRun {
            options: DocumentBatchSyncOptions {
                attachments,
                ignore_missing: false,
                pull_only: true,
            },
            now_iso: params.now_iso,
            deadline,
            tracer,
        };
        bootstrap.session.sync_documents_batch_with_refusals(
            &mut ports,
            &targets,
            &run,
            continue_on_refusal,
        )
    })?;
    if continue_on_refusal && !doc_out.refused_docs.is_empty() {
        prune_unverified_refused_documents(
            store.db_mut(),
            &doc_out.refused_docs,
            &discovered.containers_by_doc,
        )?;
    }

    let mut refused_items = bootstrap.refused_items;
    refused_items.extend(discovered.refused_items);
    refused_items.extend(doc_out.refused_items);

    Ok(OnlineSyncSummary {
        organization_count: bootstrap.synced_org_ids.len(),
        container_count: bootstrap.verified_containers.len(),
        document_count: doc_out.synced_docs,
        hydrated_blob_count: doc_out.hydrated_blobs,
        skipped_paused_organization_ids: selected.skipped_paused_organization_ids,
        refused_items: normalize_refused_items(refused_items),
    })
}

struct BootstrapContainersInput<'a> {
    memberships: &'a [OrganizationMembership],
    skipped_paused_org_ids: &'a [String],
    params: &'a OnlineSyncParams<'a>,
    own_peer_id: u64,
    deadline: Option<Instant>,
    continue_on_refusal: bool,
}

struct BootstrapContainersOutcome {
    session: CliSyncSession,
    verified_containers: Vec<ContainerRecord>,
    synced_org_ids: BTreeSet<String>,
    refused_items: Vec<RefusedSyncItem>,
}

fn sync_bootstrap_and_containers<H, K, R>(
    store: &mut NativeAccountStore,
    client: &mut SyncHttpClient<'_, H, K>,
    rng: &mut R,
    input: &BootstrapContainersInput<'_>,
    tracer: &Tracer,
) -> Result<BootstrapContainersOutcome, CliError>
where
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
    R: RngPort + ?Sized,
{
    let crypto = PureRustBulkCrypto;
    let mut target_org_ids: BTreeSet<String> = input
        .memberships
        .iter()
        .map(|m| m.organization_id.clone())
        .collect();
    let mut refused_items: Vec<RefusedSyncItem> = Vec::new();
    check_deadline(input.deadline, "syncing device chain")?;
    let mut session = tracer.span("sync device chain", || {
        CliSyncSession::bootstrap(
            store.db_mut(),
            client,
            &crypto,
            BootstrapSessionParams {
                derived: input.params.derived,
                own_user_id: input.params.user_id,
                organization_id: "",
                own_peer_id: input.own_peer_id,
                now_iso: input.params.now_iso,
            },
        )
    })?;
    tracer.span("sync principal policies", || {
        for membership in input.memberships {
            check_deadline(input.deadline, "syncing principal policies")?;
            let res = sync_principal_and_unwrap_with_refusals(
                &mut session,
                store.db_mut(),
                client,
                PrincipalSyncTarget::organization(&membership.organization_id),
                input.params.now_iso,
                input.continue_on_refusal.then_some(&mut refused_items),
            );
            match res {
                Ok(()) => {}
                Err(err) if input.continue_on_refusal && cli_err_is_item_refusal(&err) => {
                    let _ = target_org_ids.remove(&membership.organization_id);
                    refused_items.push(RefusedSyncItem {
                        kind: RefusedItemKind::Organization,
                        id: membership.organization_id.clone(),
                        reason: err.to_string(),
                    });
                }
                Err(err) => return Err(err),
            }
        }
        Ok::<(), CliError>(())
    })?;
    if target_org_ids.is_empty() {
        return Ok(BootstrapContainersOutcome {
            session,
            verified_containers: Vec::new(),
            synced_org_ids: target_org_ids,
            refused_items,
        });
    }
    check_deadline(input.deadline, "syncing container tree")?;
    let target_containers = tracer.span("sync container tree", || {
        crawl_target_container_tree_with_refusals(
            store.db_mut(),
            client,
            rng,
            &target_org_ids,
            input.skipped_paused_org_ids,
            input.params.now_iso,
            input.continue_on_refusal.then_some(&mut refused_items),
        )
    })?;
    check_deadline(input.deadline, "syncing container metadata")?;
    let container_out = tracer.span("sync container metadata", || {
        let mut ports = CliSyncPorts::new(store.db_mut(), client, &crypto, rng);
        session.sync_containers_and_metadata_with_refusals(
            &mut ports,
            &target_containers,
            input.params.now_iso,
            input.deadline,
            input.continue_on_refusal,
        )
    })?;
    let refused_container_ids: BTreeSet<&str> = container_out
        .refused_containers
        .iter()
        .map(|c| c.id.as_str())
        .collect();
    let verified_containers: Vec<ContainerRecord> = target_containers
        .into_iter()
        .filter(|c| !refused_container_ids.contains(c.id.as_str()))
        .collect();
    if input.continue_on_refusal && !container_out.refused_containers.is_empty() {
        prune_unverified_refused_containers(store.db_mut(), &container_out.refused_containers)?;
        refused_items.extend(container_out.refused_items);
    }
    Ok(BootstrapContainersOutcome {
        session,
        verified_containers,
        synced_org_ids: target_org_ids,
        refused_items,
    })
}

struct DiscoveredDocuments {
    docs: BTreeMap<String, String>,
    containers_by_doc: BTreeMap<String, BTreeSet<String>>,
    refused_items: Vec<RefusedSyncItem>,
}

fn discover_target_documents<S, R, H, K>(
    storage: &mut S,
    rng: &mut R,
    client: &mut SyncHttpClient<'_, H, K>,
    containers: &[ContainerRecord],
    now_iso: &str,
    deadline: Option<Instant>,
    continue_on_refusal: bool,
) -> Result<DiscoveredDocuments, CliError>
where
    S: StoragePort + ?Sized,
    R: RngPort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
{
    let mut docs: BTreeMap<String, String> = BTreeMap::new();
    let mut containers_by_doc: BTreeMap<String, BTreeSet<String>> = BTreeMap::new();
    let mut refused_items: Vec<RefusedSyncItem> = Vec::new();
    for ctr in containers {
        check_deadline(deadline, "discovering documents")?;
        let rev = get_document_lane_revalidation(storage, &ctr.id)?.map(|r| r.revision);
        let outcome = match crawl_container_document_lane(
            storage,
            rng,
            client,
            &ctr.id,
            DOCUMENTS_APP_KIND,
            rev.as_deref(),
            now_iso,
        ) {
            Ok(outcome) => outcome,
            Err(err) if continue_on_refusal && is_item_verification_refusal(&err) => {
                // Prune any unverified discovery stubs committed by earlier pages
                // and reset the lane watermark so the next sync re-crawls cleanly.
                prune_unverified_docs_in_container(storage, &ctr.id)?;
                refused_items.push(RefusedSyncItem {
                    kind: RefusedItemKind::Folder,
                    id: ctr.id.clone(),
                    reason: err.to_string(),
                });
                continue;
            }
            Err(err) => return Err(err.into()),
        };
        if let Some(failure) = outcome.lane_failure {
            return Err(CliError::Runtime(format!(
                "failed to discover documents in container {} (HTTP {}): {}",
                ctr.id, failure.status, failure.error
            )));
        }
        for doc_id in outcome.discovered_document_ids {
            let local_id = find_document_by_server_id(storage, DOCUMENTS_APP_KIND, &doc_id)?
                .map_or_else(|| doc_id.clone(), |d| d.local_id);
            let _ = containers_by_doc
                .entry(doc_id.clone())
                .or_default()
                .insert(ctr.id.clone());
            let _ = docs.entry(doc_id).or_insert(local_id);
        }
        for proj in list_document_projections_in_container(storage, &ctr.id)? {
            if let Some(doc_id) = proj.document_id {
                let _ = containers_by_doc
                    .entry(doc_id.clone())
                    .or_default()
                    .insert(ctr.id.clone());
                let _ = docs.entry(doc_id).or_insert(proj.local_id);
            }
        }
    }
    Ok(DiscoveredDocuments {
        docs,
        containers_by_doc,
        refused_items,
    })
}
