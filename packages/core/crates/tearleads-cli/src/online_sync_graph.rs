//! Graph-ordered container manifest verification supporting moved containers,
//! ancestor lineage replay, and historical `documentManifestContainerPaths`
//! for [`crate::online_sync`].

use std::collections::{BTreeMap, BTreeSet};

use serde_json::Value;
use tearleads_client::ports::{ClockPort, HttpPort, StoragePort};
use tearleads_engine::sync::SyncError;
use tearleads_engine::sync::http::SyncHttpClient;
use tearleads_engine::sync::projections::{
    ContainerBundleVerificationContext, verify_container_manifest_bundle,
};

use crate::error::CliError;
use crate::online_sync_keys::{SyncKeyContext, req_str};
use crate::online_sync_wire::{manifest_path_entry, manifest_ref_obj};

#[derive(Default)]
pub(crate) struct BundleVerifyGraph {
    verified: BTreeMap<String, VerifiedGraphNode>,
    visiting: BTreeSet<String>,
}

struct VerifiedGraphNode {
    container_id: String,
    manifest_ref: Value,
    path_entry: Value,
    parent_manifest_hash: Option<String>,
}

/// Verifies a raw historical container manifest path from
/// `documentManifestContainerPaths` (without unwrapping KEKs or mutating
/// head checkpoints), returning path entries ready for document verification.
pub(crate) fn verify_raw_manifest_path<S, H, K>(
    keys: &mut SyncKeyContext,
    storage: &mut S,
    client: &mut SyncHttpClient<'_, H, K>,
    raw_path: &[Value],
    history: &[Value],
    now_iso: &str,
) -> Result<Vec<Value>, CliError>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
{
    let mut bundles_by_hash: BTreeMap<&str, &Value> = BTreeMap::new();
    for b in history.iter().chain(raw_path.iter()) {
        if let Some(mh) = b.get("manifestHash").and_then(Value::as_str) {
            let _ = bundles_by_hash.insert(mh, b);
        }
    }
    let mut graph = BundleVerifyGraph::default();
    let mut verified_entries = Vec::with_capacity(raw_path.len());
    for bundle in raw_path {
        let mh = req_str(bundle, "manifestHash", "historical container manifest")?;
        let _ = verify_bundle_in_graph(
            keys,
            storage,
            client,
            &bundles_by_hash,
            &mut graph,
            mh,
            false,
            now_iso,
        )?;
        verified_entries.push(manifest_path_entry(bundle));
    }
    Ok(verified_entries)
}

fn collect_ancestor_entries(
    leaf_mh: &str,
    verified: &BTreeMap<String, VerifiedGraphNode>,
) -> Result<Vec<Value>, CliError> {
    let mut chain = Vec::new();
    let mut seen = BTreeSet::new();
    let mut cur = Some(leaf_mh);
    while let Some(mh) = cur {
        if !seen.insert(mh) {
            return Err(SyncError::Crypto("cycle in container ancestor path".to_owned()).into());
        }
        let node = verified
            .get(mh)
            .ok_or_else(|| SyncError::Crypto(format!("missing verified ancestor manifest {mh}")))?;
        chain.push(node.path_entry.clone());
        cur = node.parent_manifest_hash.as_deref();
    }
    chain.reverse();
    Ok(chain)
}

#[allow(clippy::too_many_arguments)]
pub(crate) fn verify_bundle_in_graph<S, H, K>(
    keys: &mut SyncKeyContext,
    storage: &mut S,
    client: &mut SyncHttpClient<'_, H, K>,
    bundles: &BTreeMap<&str, &Value>,
    graph: &mut BundleVerifyGraph,
    manifest_hash: &str,
    persist_checkpoint: bool,
    now_iso: &str,
) -> Result<String, CliError>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
{
    if let Some(existing) = graph.verified.get(manifest_hash)
        && !persist_checkpoint
    {
        return Ok(existing.container_id.clone());
    }
    if !graph.visiting.insert(manifest_hash.to_owned()) {
        return Err(SyncError::Crypto("cycle in container manifest history".to_owned()).into());
    }
    let bundle = bundles.get(manifest_hash).copied().ok_or_else(|| {
        SyncError::Crypto(format!(
            "missing referenced container manifest {manifest_hash}"
        ))
    })?;
    let prev_mh = bundle
        .pointer("/event/event/previousManifestHash")
        .and_then(Value::as_str);
    verify_dep_if_present(keys, storage, client, bundles, graph, prev_mh, now_iso)?;
    let body_parent_mh = bundle
        .pointer("/event/body/parentManifestHash")
        .and_then(Value::as_str);
    verify_dep_if_present(
        keys,
        storage,
        client,
        bundles,
        graph,
        body_parent_mh,
        now_iso,
    )?;
    let prev_parent_mh = prev_mh
        .and_then(|pmh| graph.verified.get(pmh))
        .and_then(|node| node.parent_manifest_hash.clone());
    verify_dep_if_present(
        keys,
        storage,
        client,
        bundles,
        graph,
        prev_parent_mh.as_deref(),
        now_iso,
    )?;

    let paths = build_graph_path_inputs(bundle, prev_mh, body_parent_mh, &graph.verified)?;
    let signer_pk = keys.resolve_event_signer(storage, client, bundle, now_iso)?;
    let principal_policies = keys.principal_policies_value();
    let summary = verify_container_manifest_bundle(
        storage,
        &ContainerBundleVerificationContext {
            bundle,
            signer_public_key: &signer_pk,
            previous_manifest: paths.prev_manifest.as_ref(),
            previous_container_path: paths.prev_path.as_ref(),
            parent_container_path: paths.parent_path.as_ref(),
            destination_parent_container_path: paths.dest_path.as_ref(),
            principal_policies: principal_policies.as_ref(),
            persist_checkpoint,
            now_iso,
        },
    )?;
    let _ = graph.visiting.remove(manifest_hash);
    let _ = graph.verified.insert(
        manifest_hash.to_owned(),
        VerifiedGraphNode {
            container_id: summary.container_id.clone(),
            manifest_ref: manifest_ref_obj(bundle),
            path_entry: manifest_path_entry(bundle),
            parent_manifest_hash: bundle
                .pointer("/state/parentManifestHash")
                .and_then(Value::as_str)
                .map(str::to_owned),
        },
    );
    Ok(summary.container_id)
}

fn verify_dep_if_present<S, H, K>(
    keys: &mut SyncKeyContext,
    storage: &mut S,
    client: &mut SyncHttpClient<'_, H, K>,
    bundles: &BTreeMap<&str, &Value>,
    graph: &mut BundleVerifyGraph,
    dep_hash: Option<&str>,
    now_iso: &str,
) -> Result<(), CliError>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
{
    if let Some(mh) = dep_hash
        && bundles.contains_key(mh)
        && !graph.verified.contains_key(mh)
    {
        let _ = verify_bundle_in_graph(keys, storage, client, bundles, graph, mh, false, now_iso)?;
    }
    Ok(())
}

#[derive(Default)]
struct GraphPathInputs {
    prev_manifest: Option<Value>,
    prev_path: Option<Value>,
    parent_path: Option<Value>,
    dest_path: Option<Value>,
}

fn build_graph_path_inputs(
    bundle: &Value,
    prev_mh: Option<&str>,
    body_parent_mh: Option<&str>,
    verified: &BTreeMap<String, VerifiedGraphNode>,
) -> Result<GraphPathInputs, CliError> {
    let event_type = bundle
        .pointer("/event/body/eventType")
        .and_then(Value::as_str)
        .unwrap_or("");
    if event_type == "container.create" {
        let parent_path = body_parent_mh
            .map(|bmh| collect_ancestor_entries(bmh, verified).map(Value::Array))
            .transpose()?;
        return Ok(GraphPathInputs {
            parent_path,
            ..GraphPathInputs::default()
        });
    }
    if let Some(pmh) = prev_mh
        && let Some(prev_node) = verified.get(pmh)
    {
        let anc_mh = match event_type {
            "container.rekey" | "container.revoke" => body_parent_mh,
            _ => prev_node.parent_manifest_hash.as_deref(),
        };
        let mut pp = match anc_mh {
            Some(amh) => collect_ancestor_entries(amh, verified)?,
            None => Vec::new(),
        };
        pp.push(prev_node.path_entry.clone());
        let dest_path = if event_type == "container.move" {
            body_parent_mh
                .map(|bmh| collect_ancestor_entries(bmh, verified).map(Value::Array))
                .transpose()?
        } else {
            None
        };
        return Ok(GraphPathInputs {
            prev_manifest: Some(prev_node.manifest_ref.clone()),
            prev_path: Some(Value::Array(pp)),
            parent_path: None,
            dest_path,
        });
    }
    Ok(GraphPathInputs::default())
}
