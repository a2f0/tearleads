//! Shared online personal-account resolution, container projection sync, and
//! export folder selection for `restore-matrix-secrets`,
//! `export-matrix-secrets`, `restore-keepass`, and `export-keepass`.

use std::collections::{BTreeMap, BTreeSet};
use std::path::Path;

use serde_json::Value;
use tearleads_client::ports::{ClockPort, HttpPort, RngPort};
use tearleads_client::repos::containers::{ContainerRecord, list_all_containers};
use tearleads_core::canonical::StringSet;
use tearleads_engine::blobs::PureRustBulkCrypto;
use tearleads_engine::seed::deterministic::unique_folder_name;
use tearleads_engine::sync::auth::AuthenticatedSession;
use tearleads_engine::sync::http::SyncHttpClient;
use tearleads_engine::sync::mutations::ContainerMutationAuthor;
use tearleads_host::account_store::NativeAccountStore;

use crate::args::GlobalOptions;
use crate::error::CliError;
use crate::io_ctx::{CliIo, DerivedIdentity, printable, random_peer_id};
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

impl PersonalAccountContext {
    /// Returns `name`, or `name (2)`, `name (3)`, ... when a top folder already has it.
    #[must_use]
    pub(crate) fn unique_top_folder_name(&self, name: &str) -> String {
        let taken = StringSet::from_iter(
            self.containers
                .iter()
                .filter(|c| c.parent_id.as_deref() == Some(self.root_id.as_str()))
                .filter_map(|c| c.display_name.clone()),
        );
        unique_folder_name(name, &taken)
    }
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
    let own_peer_id = random_peer_id(rng)?;

    let mut sync = tracer.span("sync device chain", || {
        CliSyncSession::bootstrap(
            store.db_mut(),
            client,
            &crypto,
            BootstrapSessionParams {
                derived: params.derived,
                own_user_id: &params.auth.session.user_id,
                organization_id: &organization_id,
                own_peer_id,
                now_iso: params.now_iso,
            },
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

/// What a restore or an export did not take along.
#[derive(Default)]
pub(crate) struct LeftOut(Vec<String>);

impl LeftOut {
    /// Adds `count` things, if there are any, and then `detail` in the same words.
    pub(crate) fn add(
        &mut self,
        count: usize,
        singular: &str,
        plural_form: Option<&str>,
        detail: &str,
    ) {
        if count > 0 {
            self.0
                .push(format!("{}{detail}", plural(count, singular, plural_form)));
        }
    }

    /// Prints one line, or nothing if everything was taken along.
    pub(crate) fn report<I: CliIo>(&self, io: &mut I) -> Result<(), CliError> {
        if !self.0.is_empty() {
            io.write_stdout_line(&format!("Left out: {}.", self.0.join(", ")))?;
        }
        Ok(())
    }
}

/// Refuses an export when `problems` names anything that cannot be written to `target`.
/// `noun` is what one of them is called.
///
/// # Errors
/// Returns [`CliError::Runtime`] if there is a problem, after printing each of them.
pub(crate) fn refuse_unwritable<I: CliIo>(
    io: &mut I,
    problems: &[String],
    target: &Path,
    noun: &str,
) -> Result<(), CliError> {
    if problems.is_empty() {
        return Ok(());
    }
    for problem in problems {
        io.write_stderr_line(&printable(&format!("Cannot write {problem}")))?;
    }
    Err(CliError::Runtime(format!(
        "Nothing was written to {}: fix {} in the app, then run the export again.",
        target.display(),
        plural(problems.len(), noun, None)
    )))
}

#[cfg(test)]
mod tests {
    use super::LeftOut;
    use crate::test_support::MockIo;

    #[test]
    fn a_report_names_only_what_was_left_out() {
        let mut io = MockIo::new();
        let mut left_out = LeftOut::default();
        left_out.add(0, "link", None, "");
        left_out.report(&mut io).expect("report nothing");
        assert_eq!(io.stdout_str(), "");

        left_out.add(1, "entry", Some("entries"), " in the recycle bin");
        left_out.add(2, "entry", Some("entries"), "");
        left_out.add(3, "link", None, " (not followed)");
        left_out.report(&mut io).expect("report");
        assert_eq!(
            io.stdout_str().trim_end(),
            "Left out: 1 entry in the recycle bin, 2 entries, 3 links (not followed)."
        );
    }
}
