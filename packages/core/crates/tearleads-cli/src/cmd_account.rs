//! Account and folder-browsing commands (`whoami`, `orgs`, `ls`).

use std::collections::{BTreeMap, BTreeSet};

use tearleads_client::repos::containers::{ContainerRecord, list_all_containers};
use tearleads_host::keychain::KeychainBackend;

use crate::args::GlobalOptions;
use crate::error::CliError;
use crate::io_ctx::{
    CliEnv, CliIo, HttpPortFactory, open_account_store, open_sync_account_store, printable,
    resolve_api_origin, resolve_credential, with_authenticated_session,
};
use crate::online_sync::{OnlineSyncMode, OnlineSyncParams, sync_account_online};
use crate::online_sync_orgs::{OrganizationMembership, fetch_organization_memberships};
use crate::trace::Tracer;

/// `tearleads whoami`.
///
/// Signs in via ML-DSA-87 challenge-response, prints the target, optional
/// saved label, authenticated user ID, signing fingerprint, organization ID,
/// and root container ID, then revokes the session before returning.
///
/// # Errors
/// Returns [`CliError`] on missing credentials, auth failure, or I/O error.
pub(crate) fn run_whoami<K: KeychainBackend, F: HttpPortFactory, I: CliIo>(
    env: &mut CliEnv<K, F>,
    global: &GlobalOptions,
    tracer: &Tracer,
    io: &mut I,
) -> Result<(), CliError> {
    let cred = resolve_credential(env, global, io)?;
    let api_origin = resolve_api_origin(env, global).to_owned();
    let target_display = match global.api_url.as_deref() {
        Some(url) => url.to_owned(),
        None => format!("{} ({api_origin})", global.target.as_str()),
    };
    let label = cred.saved.as_ref().and_then(|s| s.label.clone());
    let expected_uid = cred.saved.as_ref().map(|s| s.user_id.clone());
    let summary = with_authenticated_session(
        env,
        &api_origin,
        &cred.derived,
        expected_uid.as_deref(),
        tracer,
        io,
        |_client, auth, _rng| {
            Ok((
                auth.session.user_id.clone(),
                auth.organization_id.clone(),
                auth.root_container_id.clone(),
            ))
        },
    )?;

    io.write_stdout_line(&printable(&format!("target        {target_display}")))?;
    if let Some(ref lbl) = label {
        io.write_stdout_line(&printable(&format!("label         {lbl}")))?;
    }
    io.write_stdout_line(&printable(&format!("user          {}", summary.0)))?;
    io.write_stdout_line(&format!(
        "fingerprint   {}",
        cred.derived.signing_fingerprint
    ))?;
    if let Some(org_id) = summary.1 {
        io.write_stdout_line(&printable(&format!("organization  {org_id}")))?;
    }
    if let Some(root_id) = summary.2 {
        io.write_stdout_line(&printable(&format!("root          {root_id}")))?;
    }
    Ok(())
}

/// `tearleads orgs`.
///
/// Authenticates, fetches organization memberships (`GET /organization-memberships`,
/// falling back to `GET /organizations`), prints each membership cleanly, and
/// revokes the session.
///
/// # Errors
/// Returns [`CliError`] on missing credentials, auth/API error, or I/O error.
pub(crate) fn run_orgs<K: KeychainBackend, F: HttpPortFactory, I: CliIo>(
    env: &mut CliEnv<K, F>,
    global: &GlobalOptions,
    tracer: &Tracer,
    io: &mut I,
) -> Result<(), CliError> {
    let cred = resolve_credential(env, global, io)?;
    let api_origin = resolve_api_origin(env, global).to_owned();
    let expected_uid = cred.saved.as_ref().map(|s| s.user_id.clone());
    let lines = with_authenticated_session(
        env,
        &api_origin,
        &cred.derived,
        expected_uid.as_deref(),
        tracer,
        io,
        |client, _auth, _rng| {
            let memberships = tracer.span("read memberships", || {
                fetch_organization_memberships(client)
            })?;
            Ok(format_memberships(&memberships))
        },
    )?;
    if lines.is_empty() {
        io.write_stdout_line("No organizations found.")?;
    } else {
        for line in lines {
            io.write_stdout_line(&printable(&line))?;
        }
    }
    Ok(())
}

fn format_memberships(memberships: &[OrganizationMembership]) -> Vec<String> {
    let mut lines = Vec::with_capacity(memberships.len());
    for org in memberships {
        let name = org
            .name
            .as_deref()
            .filter(|s| !s.trim().is_empty())
            .unwrap_or("(name not synced)");
        let mut flags = Vec::new();
        if org.is_personal_organization_owner {
            flags.push("personal");
        }
        if org.sync_paused {
            flags.push("sync paused");
        }
        if org.leave_requested_at.is_some() {
            flags.push("leave requested");
        }
        let suffix = if flags.is_empty() {
            String::new()
        } else {
            format!("  ({})", flags.join(", "))
        };
        lines.push(format!("{}  {name}{suffix}", org.organization_id));
    }
    lines
}

/// `tearleads ls [--org <id>] [--offline]`.
///
/// By default signs in and refreshes container trees and container display names
/// from the API (using an ephemeral store when `--ephemeral`, `--key-stdin`,
/// `--api-url`, or no local `data_dir` is active). With `--offline`, reads the
/// locally cached containers under `StoreLock` without hitting the network.
///
/// # Errors
/// Returns [`CliError`] on missing credentials, sync/store/SQLite error, or I/O error.
pub(crate) fn run_ls<K: KeychainBackend, F: HttpPortFactory, I: CliIo>(
    env: &mut CliEnv<K, F>,
    global: &GlobalOptions,
    offline: bool,
    tracer: &Tracer,
    io: &mut I,
) -> Result<(), CliError> {
    let cred = resolve_credential(env, global, io)?;
    let (all, skipped_paused) = if offline {
        let mut store = open_account_store(env, global, &cred)?;
        let containers = tracer.span("read local folders", || {
            list_all_containers(store.db_mut()).map_err(CliError::from)
        })?;
        store.close_now();
        (containers, Vec::new())
    } else {
        let api_origin = resolve_api_origin(env, global).to_owned();
        let expected_uid = cred.saved.as_ref().map(|s| s.user_id.clone());
        let now_iso = env.clock.now_iso();
        let mut store = open_sync_account_store(env, global, &cred)?;
        let res = with_authenticated_session(
            env,
            &api_origin,
            &cred.derived,
            expected_uid.as_deref(),
            tracer,
            io,
            |client, auth, rng| {
                let summary = sync_account_online(
                    &mut store,
                    client,
                    rng,
                    &OnlineSyncParams {
                        user_id: &auth.session.user_id,
                        derived: &cred.derived,
                        requested_org_id: global.org.as_deref(),
                        mode: OnlineSyncMode::ContainersOnly,
                        now_iso: &now_iso,
                    },
                    tracer,
                )?;
                tracer.event(&format!(
                    "synced {} org(s), {} container(s)",
                    summary.organization_count, summary.container_count
                ));
                let containers = list_all_containers(store.db_mut())?;
                Ok((containers, summary.skipped_paused_organization_ids))
            },
        );
        store.close_now();
        res?
    };

    let skipped_set: BTreeSet<&str> = skipped_paused.iter().map(String::as_str).collect();
    let filtered: Vec<ContainerRecord> = match global.org {
        Some(ref org_id) => all
            .into_iter()
            .filter(|c| &c.organization_id == org_id)
            .collect(),
        None if !skipped_set.is_empty() => all
            .into_iter()
            .filter(|c| !skipped_set.contains(c.organization_id.as_str()))
            .collect(),
        None => all,
    };
    if filtered.is_empty() {
        io.write_stdout_line(if offline {
            "No local folders cached."
        } else {
            "No folders found."
        })?;
        return Ok(());
    }
    for line in format_container_tree(&filtered) {
        io.write_stdout_line(&printable(&line))?;
    }
    Ok(())
}

fn format_container_tree(containers: &[ContainerRecord]) -> Vec<String> {
    let present_ids: BTreeSet<&str> = containers.iter().map(|c| c.id.as_str()).collect();
    let mut by_parent: BTreeMap<Option<&str>, Vec<&ContainerRecord>> = BTreeMap::new();
    for c in containers {
        // Render orphan containers (parent not cached or filtered out by --org) as roots.
        let effective_parent = c
            .parent_id
            .as_deref()
            .filter(|pid| present_ids.contains(pid));
        by_parent.entry(effective_parent).or_default().push(c);
    }
    for children in by_parent.values_mut() {
        children.sort_by(|a, b| {
            let name_a = a.display_name.as_deref().unwrap_or("");
            let name_b = b.display_name.as_deref().unwrap_or("");
            name_a.cmp(name_b).then_with(|| a.id.cmp(&b.id))
        });
    }
    let mut visited = BTreeSet::new();
    let mut lines = Vec::new();
    render_subtree(&by_parent, None, 0, &mut visited, &mut lines);

    // Any containers still unvisited participate in parent cycles (A -> B -> A or A -> A);
    // render them deterministically as roots rather than silently dropping them.
    let mut remaining: Vec<&ContainerRecord> = containers
        .iter()
        .filter(|c| !visited.contains(c.id.as_str()))
        .collect();
    remaining.sort_by(|a, b| {
        let name_a = a.display_name.as_deref().unwrap_or("");
        let name_b = b.display_name.as_deref().unwrap_or("");
        name_a.cmp(name_b).then_with(|| a.id.cmp(&b.id))
    });
    for node in remaining {
        if visited.insert(node.id.as_str()) {
            render_single_node(&by_parent, node, 0, &mut visited, &mut lines);
        }
    }
    lines
}

fn render_subtree<'a>(
    by_parent: &BTreeMap<Option<&'a str>, Vec<&'a ContainerRecord>>,
    parent: Option<&'a str>,
    depth: usize,
    visited: &mut BTreeSet<&'a str>,
    lines: &mut Vec<String>,
) {
    let Some(children) = by_parent.get(&parent) else {
        return;
    };
    for child in children {
        if visited.insert(child.id.as_str()) {
            render_single_node(by_parent, child, depth, visited, lines);
        }
    }
}

fn render_single_node<'a>(
    by_parent: &BTreeMap<Option<&'a str>, Vec<&'a ContainerRecord>>,
    node: &'a ContainerRecord,
    depth: usize,
    visited: &mut BTreeSet<&'a str>,
    lines: &mut Vec<String>,
) {
    let indent = "  ".repeat(depth);
    let label = node
        .display_name
        .as_deref()
        .filter(|s| !s.trim().is_empty())
        .or(node.system_slot.as_deref())
        .unwrap_or("/");
    lines.push(format!("{indent}{label}  ({})", node.id));
    if depth < 64 {
        render_subtree(by_parent, Some(node.id.as_str()), depth + 1, visited, lines);
    }
}
