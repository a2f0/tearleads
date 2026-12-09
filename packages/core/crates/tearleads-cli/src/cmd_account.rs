//! Account and folder-browsing commands (`whoami`, `orgs`, `ls`).

use std::collections::{BTreeMap, BTreeSet};

use serde_json::Value;
use tearleads_client::repos::containers::{ContainerRecord, list_all_containers};
use tearleads_host::keychain::KeychainBackend;

use crate::args::GlobalOptions;
use crate::error::CliError;
use crate::io_ctx::{
    CliEnv, CliIo, HttpPortFactory, open_account_store, printable, resolve_api_origin,
    resolve_credential, with_authenticated_session,
};

/// `tearleads whoami`.
///
/// Signs in via ML-DSA-87 challenge-response, prints the authenticated user ID,
/// signing fingerprint, organization ID, and root container ID, then revokes
/// the session before returning.
///
/// # Errors
/// Returns [`CliError`] on missing credentials, auth failure, or I/O error.
pub(crate) fn run_whoami<K: KeychainBackend, F: HttpPortFactory, I: CliIo>(
    env: &mut CliEnv<K, F>,
    global: &GlobalOptions,
    io: &mut I,
) -> Result<(), CliError> {
    let cred = resolve_credential(env, global, io)?;
    let api_origin = resolve_api_origin(global).to_owned();
    let expected_uid = cred.saved.as_ref().map(|s| s.user_id.clone());
    let summary = with_authenticated_session(
        env,
        &api_origin,
        &cred.derived,
        expected_uid.as_deref(),
        io,
        |_client, auth| {
            Ok((
                auth.session.user_id.clone(),
                auth.organization_id.clone(),
                auth.root_container_id.clone(),
            ))
        },
    )?;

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
/// Authenticates, fetches organization memberships via `GET /organizations`,
/// prints each membership cleanly, and revokes the session.
///
/// # Errors
/// Returns [`CliError`] on missing credentials, auth/API error, or I/O error.
pub(crate) fn run_orgs<K: KeychainBackend, F: HttpPortFactory, I: CliIo>(
    env: &mut CliEnv<K, F>,
    global: &GlobalOptions,
    io: &mut I,
) -> Result<(), CliError> {
    let cred = resolve_credential(env, global, io)?;
    let api_origin = resolve_api_origin(global).to_owned();
    let expected_uid = cred.saved.as_ref().map(|s| s.user_id.clone());
    let lines = with_authenticated_session(
        env,
        &api_origin,
        &cred.derived,
        expected_uid.as_deref(),
        io,
        |client, _auth| {
            let body = client.get_json("/organizations", true)?;
            Ok(format_organizations_response(&body))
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

fn format_organizations_response(body: &Value) -> Vec<String> {
    let Some(orgs) = body
        .get("organizations")
        .and_then(Value::as_array)
        .or_else(|| body.as_array())
    else {
        return Vec::new();
    };
    let mut lines = Vec::with_capacity(orgs.len());
    for org in orgs {
        let id = org
            .get("organizationId")
            .or_else(|| org.get("id"))
            .and_then(Value::as_str)
            .unwrap_or("(unknown)");
        let name = org
            .get("name")
            .and_then(Value::as_str)
            .filter(|s| !s.trim().is_empty())
            .unwrap_or("(name not synced)");
        let mut flags = Vec::new();
        if org
            .get("isPersonalOrganizationOwner")
            .and_then(Value::as_bool)
            .unwrap_or(false)
        {
            flags.push("personal");
        }
        if org
            .get("syncPaused")
            .and_then(Value::as_bool)
            .unwrap_or(false)
        {
            flags.push("sync paused");
        }
        let suffix = if flags.is_empty() {
            String::new()
        } else {
            format!("  ({})", flags.join(", "))
        };
        lines.push(format!("{id}  {name}{suffix}"));
    }
    lines
}

/// `tearleads ls [--org <id>]`.
///
/// Opens the account's encrypted local SQLite store under `StoreLock` and
/// prints the cached indented folder tree.
///
/// # Errors
/// Returns [`CliError`] on missing credentials, store lock/SQLite error, or I/O error.
pub(crate) fn run_ls<K: KeychainBackend, F: HttpPortFactory, I: CliIo>(
    env: &CliEnv<K, F>,
    global: &GlobalOptions,
    io: &mut I,
) -> Result<(), CliError> {
    let cred = resolve_credential(env, global, io)?;
    let mut store = open_account_store(env, global, &cred)?;
    let all = list_all_containers(store.db_mut())?;
    store.close_now();

    let filtered: Vec<ContainerRecord> = match global.org {
        Some(ref org_id) => all
            .into_iter()
            .filter(|c| &c.organization_id == org_id)
            .collect(),
        None => all,
    };
    if filtered.is_empty() {
        io.write_stdout_line("No local folders cached.")?;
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
