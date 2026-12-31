//! Shared online personal-account resolution, container projection sync, and
//! export folder selection for `restore-matrix-secrets`,
//! `export-matrix-secrets`, `restore-keepass`, and `export-keepass`.

use std::collections::{BTreeMap, BTreeSet};

use serde_json::{Value, json};
use tearleads_client::ports::{ClockPort, HttpPort, RngPort};
use tearleads_client::repos::containers::{ContainerRecord, list_all_containers};
use tearleads_engine::blobs::PureRustBulkCrypto;
use tearleads_engine::crdt::derive_peer_id;
use tearleads_engine::sync::SyncError;
use tearleads_engine::sync::auth::AuthenticatedSession;
use tearleads_engine::sync::http::SyncHttpClient;
use tearleads_engine::sync::mutations::ContainerMutationAuthor;
use tearleads_host::account_store::NativeAccountStore;

use crate::args::GlobalOptions;
use crate::error::CliError;
use crate::io_ctx::DerivedIdentity;
use crate::online_sync_containers::crawl_target_container_tree;
use crate::online_sync_keys::{BootstrapSessionParams, CliSyncSession};
use crate::online_sync_lanes::CliSyncPorts;
use crate::online_sync_orgs::{fetch_organization_memberships, sync_principal_and_unwrap};
use crate::trace::Tracer;

const NAMES_PENDING: &str =
    "Some folder names have not reached this device yet; run the export again.";
const ROOT_IDENTITY_ERR: &str = "Could not resolve the account's root and signing identity.";

/// Synced personal-organization account state ready for restore or export.
pub(crate) struct PersonalAccountContext {
    /// Personal root container ID.
    pub(crate) root_id: String,
    /// Author signer identity (`signing-key:<fingerprint>`).
    pub(crate) author: ContainerMutationAuthor,
    /// Shared [`tearleads_engine::sync::executor::DefaultSyncLaneExecutor`] CLI session.
    pub(crate) sync: CliSyncSession,
    /// Personal-organization containers (with synced metadata display names).
    pub(crate) containers: Vec<ContainerRecord>,
    /// Verified container writer projections indexed by `container_id`.
    pub(crate) container_projections: BTreeMap<String, Value>,
    /// Containers whose display-name metadata finished syncing cleanly.
    pub(crate) metadata_ready_ids: BTreeSet<String>,
    /// Unique Loro peer ID for this session.
    pub(crate) own_peer_id: u64,
}

/// Parameters for [`resolve_personal_account`].
#[derive(Clone, Copy)]
pub(crate) struct ResolvePersonalAccountParams<'a> {
    pub(crate) auth: &'a AuthenticatedSession,
    pub(crate) derived: &'a DerivedIdentity,
    pub(crate) requested_org_id: Option<&'a str>,
    pub(crate) command_name: &'a str,
    pub(crate) now_iso: &'a str,
}

impl<'a> ResolvePersonalAccountParams<'a> {
    #[must_use]
    pub(crate) const fn new(
        auth: &'a AuthenticatedSession,
        derived: &'a DerivedIdentity,
        requested_org_id: Option<&'a str>,
        command_name: &'a str,
        now_iso: &'a str,
    ) -> Self {
        Self {
            auth,
            derived,
            requested_org_id,
            command_name,
            now_iso,
        }
    }
}

/// Resolves the signed-in account's personal organization, syncs its container
/// tree and metadata documents, and returns verified writer projections.
///
/// # Errors
/// Returns [`CliError`] if `--org` is not the personal organization, the root
/// container is missing, or sync/verification fails.
pub(crate) fn resolve_personal_account<H, K, R>(
    store: &mut NativeAccountStore,
    client: &mut SyncHttpClient<'_, H, K>,
    rng: &mut R,
    params: ResolvePersonalAccountParams<'_>,
    tracer: &Tracer,
) -> Result<PersonalAccountContext, CliError>
where
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
    R: RngPort + ?Sized,
{
    let (organization_id, root_id) = select_personal_org_and_root(client, params, tracer)?;
    let crypto = PureRustBulkCrypto;
    let mut peer_seed = [0_u8; 32];
    rng.fill_bytes(&mut peer_seed)
        .map_err(|e| CliError::Runtime(e.to_string()))?;
    let own_peer_id = derive_peer_id(&peer_seed);

    let mut sync = tracer.span("sync device chain", || {
        CliSyncSession::bootstrap(
            store.db_mut(),
            client,
            &crypto,
            BootstrapSessionParams::new(
                params.derived,
                &params.auth.session.user_id,
                &organization_id,
                own_peer_id,
                params.now_iso,
            ),
        )
    })?;

    tracer.span("sync principal policies", || {
        sync_principal_and_unwrap(
            &mut sync,
            store.db_mut(),
            client,
            &organization_id,
            "organization",
            &organization_id,
            params.now_iso,
        )
    })?;

    let target_orgs = BTreeSet::from([organization_id.clone()]);
    let crawled = tracer.span("sync container tree", || {
        crawl_target_container_tree(
            store.db_mut(),
            client,
            rng,
            &target_orgs,
            &[],
            params.now_iso,
        )
    })?;

    let (container_projections, metadata_ready_ids) =
        tracer.span("sync container metadata", || {
            let mut ports = CliSyncPorts::new(store.db_mut(), client, &crypto, rng);
            sync.sync_containers_and_metadata(&mut ports, &crawled, params.now_iso, None)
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
        return Err(CliError::Runtime(ROOT_IDENTITY_ERR.to_owned()));
    }

    let author = sync.executor.author().clone();
    Ok(PersonalAccountContext {
        root_id,
        author,
        sync,
        containers,
        container_projections,
        metadata_ready_ids,
        own_peer_id,
    })
}

fn select_personal_org_and_root<H: HttpPort + ?Sized, K: ClockPort + ?Sized>(
    client: &mut SyncHttpClient<'_, H, K>,
    params: ResolvePersonalAccountParams<'_>,
    tracer: &Tracer,
) -> Result<(String, String), CliError> {
    let personal_org_msg = format!(
        "{} requires the signed-in account's personal organization.",
        params.command_name
    );
    if let Some(req_org) = params.requested_org_id
        && params.auth.organization_id.as_deref() != Some(req_org)
    {
        return Err(CliError::Runtime(personal_org_msg));
    }
    let memberships = tracer.span("read memberships", || {
        fetch_organization_memberships(client)
    })?;
    let personal_org = memberships
        .iter()
        .find(|m| m.is_personal_organization_owner)
        .filter(|m| params.auth.organization_id.as_deref() == Some(m.organization_id.as_str()))
        .ok_or(CliError::Runtime(personal_org_msg))?;
    let root_id = params
        .auth
        .root_container_id
        .clone()
        .filter(|s| !s.is_empty())
        .ok_or_else(|| CliError::Runtime(ROOT_IDENTITY_ERR.to_owned()))?;
    Ok((personal_org.organization_id.clone(), root_id))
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
    let mut seen = BTreeSet::from([top.id.as_str()]);
    let mut idx = 0_usize;
    while let Some(parent) = subtree.get(idx).copied() {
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

/// Formats singular/plural count strings.
#[must_use]
pub(crate) fn plural(count: usize, singular: &str, plural_form: Option<&str>) -> String {
    match (count, plural_form) {
        (1, _) => format!("1 {singular}"),
        (_, Some(p)) => format!("{count} {p}"),
        (_, None) => format!("{count} {singular}s"),
    }
}

/// Wraps a mid-restore error with the name of the partially created folder.
#[must_use]
pub(crate) fn partial_restore_error(err: &CliError, folder_name: &str) -> CliError {
    CliError::Runtime(format!(
        "{err} Delete the folder \"{folder_name}\" if it was created, then run the command again."
    ))
}

pub(crate) const MAX_STALE_USER_RETRIES: usize = 2;

/// Returns the stale recipient `user_id` when `err` is `RecipientBehind(User(..))`
/// (for example after another device pairs concurrently while CLI seeding runs).
pub(crate) fn stale_recipient_user_id(err: &CliError) -> Option<String> {
    use tearleads_engine::{
        seed::SeedError, sync::SyncError, sync::recipient_checkpoints::Recipient,
    };
    match err {
        CliError::Seed(SeedError::Sync(SyncError::RecipientBehind(Recipient::User(uid))))
        | CliError::Sync(SyncError::RecipientBehind(Recipient::User(uid))) => Some(uid.clone()),
        _ => None,
    }
}

/// Refreshes the authenticated owner's own verified device chain and opened
/// user key epochs after a concurrent device pairing or rotation.
pub(crate) fn refresh_own_user_chain<S, H, K, C>(
    sync: &mut CliSyncSession,
    storage: &mut S,
    client: &mut SyncHttpClient<'_, H, K>,
    crypto: &C,
    derived: &DerivedIdentity,
    own_user_id: &str,
    now_iso: &str,
) -> Result<(), CliError>
where
    S: tearleads_client::ports::StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
    C: tearleads_client::ports::BulkCryptoPort + ?Sized,
{
    let synced = crate::online_sync_policy::sync_own_device_chain(
        storage,
        client,
        derived,
        own_user_id,
        now_iso,
    )?;
    sync.executor
        .register_synced_user_chain(&derived.keys.signing_public_key, &synced)?;
    let opened = crate::online_sync_policy::open_own_device_keys(
        storage,
        client,
        crypto,
        derived,
        own_user_id,
        &synced,
        &mut sync
            .executor
            .caller_keys_mut()
            .user_secret_keys_by_fingerprint,
    )?;
    if opened.epoch1_secret_key.is_some() {
        sync.own_epoch1_encryption_secret_key = opened.epoch1_secret_key;
    }
    if opened.latest_secret_key.is_some() {
        sync.own_latest_encryption_secret_key = opened.latest_secret_key;
    }
    if let Some(target) = opened.latest_target {
        sync.executor.register_user_target(target);
    }
    Ok(())
}

/// Refreshes a stale user's verified device chain (and the owner org's policy heads
/// when `resync_org_policy` is true) before retrying an idempotent seed stage.
pub(crate) fn refresh_stale_seed_user<H: HttpPort + ?Sized, K: ClockPort + ?Sized>(
    store: &mut NativeAccountStore,
    client: &mut SyncHttpClient<'_, H, K>,
    account: &mut PersonalAccountContext,
    derived: &DerivedIdentity,
    stale_uid: &str,
    resync_org_policy: bool,
    now_iso: &str,
) -> Result<(), CliError> {
    let org_id = account.author.organization_id.clone();
    let crypto = PureRustBulkCrypto;
    if stale_uid == account.author.signer_user_id {
        refresh_own_user_chain(
            &mut account.sync,
            store.db_mut(),
            client,
            &crypto,
            derived,
            stale_uid,
            now_iso,
        )?;
    } else {
        account
            .sync
            .refresh_user_chain(store.db_mut(), client, &org_id, stale_uid, now_iso)?;
    }
    if resync_org_policy {
        crate::online_sync_orgs::sync_principal_and_unwrap(
            &mut account.sync,
            store.db_mut(),
            client,
            &org_id,
            "organization",
            &org_id,
            now_iso,
        )?;
    }
    let refresh_ids: BTreeSet<String> = std::iter::once(account.root_id.clone())
        .chain(
            account
                .containers
                .iter()
                .filter(|c| {
                    c.system_slot.is_some() && account.container_projections.contains_key(&c.id)
                })
                .map(|c| c.id.clone()),
        )
        .collect();
    for cid in refresh_ids {
        let verified = account.sync.executor.verify_and_unwrap_container(
            store.db_mut(),
            client,
            &crypto,
            &mut account.sync.held_citations,
            tearleads_engine::sync::ContainerUnwrapRequest::with_history(&cid, now_iso),
        )?;
        let _ = account
            .container_projections
            .insert(cid, verified.projection);
    }
    Ok(())
}
