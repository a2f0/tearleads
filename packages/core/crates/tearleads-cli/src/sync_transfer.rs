//! Shared online personal-account resolution, container projection sync, and
//! export folder selection for `restore-matrix-secrets`,
//! `export-matrix-secrets`, `restore-keepass`, and `export-keepass`.

use std::collections::{BTreeMap, BTreeSet};

use serde_json::{Value, json};
use tearleads_client::ports::{ClockPort, HttpPort, RngPort, StoragePort};
use tearleads_client::repos::containers::{ContainerRecord, get_container, list_all_containers};
use tearleads_engine::blobs::PureRustBulkCrypto;
use tearleads_engine::crdt::derive_peer_id;
use tearleads_engine::sync::SyncError;
use tearleads_engine::sync::auth::AuthenticatedSession;
use tearleads_engine::sync::document_sync_wire::WriterKeyIdentity;
use tearleads_engine::sync::http::SyncHttpClient;
use tearleads_engine::sync::mutations::ContainerMutationAuthor;
use tearleads_engine::sync::projections::query_container_writer_projections;
use tearleads_engine::sync::projections_wire::DecodedContainerProjectionItem;
use tearleads_host::account_store::NativeAccountStore;

use crate::args::GlobalOptions;
use crate::error::CliError;
use crate::io_ctx::DerivedIdentity;
use crate::online_sync_attachments::{PullContainerMetadataInput, pull_container_metadata_doc};
use crate::online_sync_containers::{
    crawl_target_container_tree, verify_and_unwrap_container_path,
};
use crate::online_sync_keys::SyncKeyContext;
use crate::online_sync_orgs::{fetch_organization_memberships, sync_principal_and_unwrap};
use crate::trace::Tracer;

const NAMES_PENDING: &str =
    "Some folder names have not reached this device yet; run the export again.";

/// Synced personal-organization account state ready for restore or export.
pub(crate) struct PersonalAccountContext {
    /// Personal root container ID.
    pub(crate) root_id: String,
    /// Author signer identity (`signing-key:<fingerprint>`).
    pub(crate) author: ContainerMutationAuthor,
    /// Verified cryptographic keys, KEKs, and held projection citations.
    pub(crate) keys: SyncKeyContext,
    /// Personal-organization containers (with synced metadata display names).
    pub(crate) containers: Vec<ContainerRecord>,
    /// Verified container writer projections indexed by `container_id`.
    pub(crate) container_projections: BTreeMap<String, Value>,
    /// Containers whose display-name metadata finished syncing cleanly.
    pub(crate) metadata_ready_ids: BTreeSet<String>,
    /// Unique Loro peer ID for this session.
    pub(crate) own_peer_id: u64,
}

/// Resolves the signed-in account's personal organization, syncs its container
/// tree and metadata documents, and returns verified writer projections.
///
/// # Errors
/// Returns [`CliError`] if `--org` is not the personal organization, the root
/// container is missing, or sync/verification fails.
#[allow(clippy::too_many_arguments)]
pub(crate) fn resolve_personal_account<H, K, R>(
    store: &mut NativeAccountStore,
    client: &mut SyncHttpClient<'_, H, K>,
    rng: &mut R,
    auth: &AuthenticatedSession,
    derived: &DerivedIdentity,
    requested_org_id: Option<&str>,
    command_name: &str,
    now_iso: &str,
    tracer: &Tracer,
) -> Result<PersonalAccountContext, CliError>
where
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
    R: RngPort + ?Sized,
{
    let (organization_id, root_id) =
        select_personal_org_and_root(client, auth, requested_org_id, command_name, tracer)?;
    let crypto = PureRustBulkCrypto;
    let mut peer_seed = [0_u8; 32];
    rng.fill_bytes(&mut peer_seed)
        .map_err(|e| CliError::Runtime(e.to_string()))?;
    let own_peer_id = derive_peer_id(&peer_seed);

    let mut keys = tracer.span("sync device chain", || {
        SyncKeyContext::bootstrap(
            store.db_mut(),
            client,
            &crypto,
            derived,
            &auth.session.user_id,
            now_iso,
        )
    })?;
    let signer_device_id = format!("signing-key:{}", derived.signing_fingerprint);
    let _ = keys.writer_public_keys.insert(
        WriterKeyIdentity::new(
            &auth.session.user_id,
            &signer_device_id,
            &derived.signing_fingerprint,
        ),
        derived.keys.signing_public_key.clone(),
    );

    tracer.span("sync principal policies", || {
        sync_principal_and_unwrap(
            &mut keys,
            store.db_mut(),
            client,
            &organization_id,
            "organization",
            &organization_id,
            now_iso,
        )
    })?;

    let mut target_orgs = BTreeSet::new();
    let _ = target_orgs.insert(organization_id.clone());
    let crawled = tracer.span("sync container tree", || {
        crawl_target_container_tree(store.db_mut(), client, rng, &target_orgs, now_iso)
    })?;

    let (container_projections, metadata_ready_ids) =
        tracer.span("sync container metadata", || {
            sync_personal_container_projections(
                &mut keys,
                store.db_mut(),
                client,
                crypto,
                &crawled,
                own_peer_id,
                now_iso,
            )
        })?;

    let containers: Vec<ContainerRecord> = list_all_containers(store.db_mut())?
        .into_iter()
        .filter(|c| c.organization_id == organization_id)
        .collect();
    if !containers
        .iter()
        .any(|c| c.id == root_id && c.parent_id.is_none())
        || !container_projections.contains_key(&root_id)
    {
        return Err(CliError::Runtime(
            "Could not resolve the account's root and signing identity.".to_owned(),
        ));
    }

    let author = ContainerMutationAuthor {
        organization_id,
        signer_user_id: auth.session.user_id.clone(),
        signer_device_id,
        signer_public_key: derived.keys.signing_public_key.clone(),
        signer_secret_key: derived.keys.signing_secret_key.clone(),
    };
    Ok(PersonalAccountContext {
        root_id,
        author,
        keys,
        containers,
        container_projections,
        metadata_ready_ids,
        own_peer_id,
    })
}

fn select_personal_org_and_root<H: HttpPort + ?Sized, K: ClockPort + ?Sized>(
    client: &mut SyncHttpClient<'_, H, K>,
    auth: &AuthenticatedSession,
    requested_org_id: Option<&str>,
    command_name: &str,
    tracer: &Tracer,
) -> Result<(String, String), CliError> {
    let personal_org_msg =
        format!("{command_name} requires the signed-in account's personal organization.");
    if let Some(req_org) = requested_org_id
        && auth.organization_id.as_deref() != Some(req_org)
    {
        return Err(CliError::Runtime(personal_org_msg));
    }
    let memberships = tracer.span("read memberships", || {
        fetch_organization_memberships(client)
    })?;
    let personal_org = memberships
        .iter()
        .find(|m| m.is_personal_organization_owner)
        .filter(|m| auth.organization_id.as_deref() == Some(m.organization_id.as_str()))
        .ok_or(CliError::Runtime(personal_org_msg))?;
    let root_id = auth
        .root_container_id
        .clone()
        .filter(|s| !s.is_empty())
        .ok_or_else(|| {
            CliError::Runtime(
                "Could not resolve the account's root and signing identity.".to_owned(),
            )
        })?;
    Ok((personal_org.organization_id.clone(), root_id))
}

fn sync_personal_container_projections<S, H, K>(
    keys: &mut SyncKeyContext,
    storage: &mut S,
    client: &mut SyncHttpClient<'_, H, K>,
    crypto: PureRustBulkCrypto,
    containers: &[ContainerRecord],
    own_peer_id: u64,
    now_iso: &str,
) -> Result<(BTreeMap<String, Value>, BTreeSet<String>), CliError>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
{
    let mut projections = BTreeMap::new();
    let mut metadata_ready = BTreeSet::new();
    if containers.is_empty() {
        return Ok((projections, metadata_ready));
    }
    let ids: Vec<String> = containers.iter().map(|c| c.id.clone()).collect();
    let batch = query_container_writer_projections(client, &ids, true, &mut keys.held_citations)?;
    for item in batch.results {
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
        let verified_path =
            verify_and_unwrap_container_path(keys, storage, client, &crypto, &projection, now_iso)?;
        let _ = projections.insert(container_id.clone(), projection);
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
                    verified_paths: &[verified_path],
                    own_peer_id,
                    now_iso,
                },
            )?;
            let _ = metadata_ready.insert(container_id);
        } else {
            let _ = metadata_ready.insert(container_id);
        }
    }
    Ok((projections, metadata_ready))
}

/// Returns `name`, or `name (2)`, `name (3)`, ... when a sibling already has it.
#[must_use]
pub(crate) fn unique_folder_name(name: &str, sibling_names: &BTreeSet<String>) -> String {
    if !sibling_names.contains(name) {
        return name.to_owned();
    }
    let mut suffix = 2_usize;
    loop {
        let candidate = format!("{name} ({suffix})");
        if !sibling_names.contains(&candidate) {
            return candidate;
        }
        suffix = suffix.saturating_add(1);
    }
}

/// Extracts `[{ containerId, manifestHash }]` and sorted unique `manifestHash`es
/// from a verified container writer projection.
pub(crate) fn extract_path_refs_and_hashes(
    projection: &Value,
) -> Result<(Vec<Value>, Vec<String>), CliError> {
    let path = projection
        .get("path")
        .and_then(Value::as_array)
        .filter(|a| !a.is_empty())
        .ok_or_else(|| {
            SyncError::Protocol("container writer projection missing path".to_owned())
        })?;
    let mut refs = Vec::with_capacity(path.len());
    let mut hashes = BTreeSet::new();
    for bundle in path {
        let cid = bundle
            .pointer("/state/containerId")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
            .ok_or_else(|| {
                SyncError::Protocol("path bundle missing state.containerId".to_owned())
            })?;
        let mh = bundle
            .get("manifestHash")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
            .ok_or_else(|| SyncError::Protocol("path bundle missing manifestHash".to_owned()))?;
        refs.push(json!({ "containerId": cid, "manifestHash": mh }));
        let _ = hashes.insert(mh.to_owned());
    }
    Ok((refs, hashes.into_iter().collect()))
}

/// Selects the top folder for an export (`exportFolder.ts::selectExportFolder` parity).
///
/// # Errors
/// Returns [`CliError::Runtime`] if the folder is root/system, missing, ambiguous,
/// or has unsynced folder names.
pub(crate) fn select_export_folder<'a>(
    containers: &'a [ContainerRecord],
    root_id: &str,
    metadata_ready_ids: &BTreeSet<String>,
    selector: &str,
    api_label: &str,
) -> Result<&'a ContainerRecord, CliError> {
    if let Some(by_id) = containers.iter().find(|c| c.id == selector) {
        if by_id.id == root_id || by_id.system_slot.is_some() {
            return Err(CliError::Runtime(format!(
                "{selector} is your root or a system folder; pass a folder you made, such as the one a restore made."
            )));
        }
        return Ok(by_id);
    }
    let under_root: Vec<&ContainerRecord> = containers
        .iter()
        .filter(|c| c.parent_id.as_deref() == Some(root_id) && c.system_slot.is_none())
        .collect();
    let named: Vec<&ContainerRecord> = under_root
        .iter()
        .copied()
        .filter(|c| {
            metadata_ready_ids.contains(&c.id)
                && c.display_name.as_deref().unwrap_or("") == selector
        })
        .collect();
    match named.as_slice() {
        [only] => Ok(only),
        [] => {
            if under_root
                .iter()
                .any(|c| !metadata_ready_ids.contains(&c.id))
            {
                Err(CliError::Runtime(NAMES_PENDING.to_owned()))
            } else {
                Err(CliError::Runtime(format!(
                    "No folder named \"{selector}\" under your root on {api_label}; pass --name with the folder's name or ID (tearleads ls lists them)."
                )))
            }
        }
        many => {
            let ids: Vec<&str> = many.iter().map(|c| c.id.as_str()).collect();
            Err(CliError::Runtime(format!(
                "{} folders under your root are named \"{selector}\"; pass one's ID with --name: {}.",
                many.len(),
                ids.join(", ")
            )))
        }
    }
}

/// Collects `top` and every non-system descendant folder in parent-first BFS
/// order (`exportFolder.ts::exportSubtree` parity).
///
/// # Errors
/// Returns [`CliError::Runtime`] if any folder in the subtree lacks synced metadata.
pub(crate) fn collect_export_subtree<'a>(
    containers: &'a [ContainerRecord],
    top: &'a ContainerRecord,
    metadata_ready_ids: &BTreeSet<String>,
) -> Result<Vec<&'a ContainerRecord>, CliError> {
    let mut subtree = vec![top];
    let mut seen = BTreeSet::new();
    let _ = seen.insert(top.id.as_str());
    let mut idx = 0_usize;
    while idx < subtree.len() {
        let Some(parent) = subtree.get(idx).copied() else {
            break;
        };
        idx += 1;
        for child in containers {
            if child.parent_id.as_deref() == Some(parent.id.as_str())
                && child.system_slot.is_none()
                && seen.insert(child.id.as_str())
            {
                subtree.push(child);
            }
        }
    }
    if subtree.iter().any(|c| !metadata_ready_ids.contains(&c.id)) {
        return Err(CliError::Runtime(NAMES_PENDING.to_owned()));
    }
    Ok(subtree)
}

/// Formats an API target label for human summaries (matching `account.ts::apiLabel`).
#[must_use]
pub(crate) fn api_label(global: &GlobalOptions) -> String {
    global
        .api_url
        .clone()
        .unwrap_or_else(|| global.target.as_str().to_owned())
}

/// Formats singular/plural count strings (matching `packages/cli/src/plural.ts`).
#[must_use]
pub(crate) fn plural(count: usize, singular: &str, plural_form: Option<&str>) -> String {
    if count == 1 {
        format!("1 {singular}")
    } else if let Some(p) = plural_form {
        format!("{count} {p}")
    } else {
        format!("{count} {singular}s")
    }
}

/// Wraps a mid-restore error with the name of the partially created folder.
#[must_use]
pub(crate) fn partial_restore_error(err: &CliError, folder_name: &str) -> CliError {
    CliError::Runtime(format!(
        "{err} Delete the folder \"{folder_name}\" if it was created, then run the command again."
    ))
}
