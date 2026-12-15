//! Container-grant target expansion and ancestor-first sorting for group
//! policy rematerialization batches.

use std::collections::BTreeSet;

use serde_json::Value;
use tearleads_engine::sync::SyncError;

use crate::commands_remote_org_remat_plan::{GrantBatchTarget, RematBatchState};

pub(crate) enum GrantTargetOp<'a> {
    Grant(&'a str),
    IntermediateRekey,
}

fn synthesize_prefix_projection(
    descendant_proj: &Value,
    mid_idx: usize,
    mid_id: &str,
) -> Option<Value> {
    let path = descendant_proj.get("path")?.as_array()?;
    let keks = descendant_proj.get("containerKeks")?.as_array()?;
    let (Some(path_prefix), Some(keks_prefix)) = (path.get(..=mid_idx), keks.get(..=mid_idx))
    else {
        return None;
    };
    let mut obj = descendant_proj.as_object()?.clone();
    obj.insert("containerId".to_owned(), Value::String(mid_id.to_owned()));
    obj.insert("path".to_owned(), Value::Array(path_prefix.to_vec()));
    obj.insert(
        "containerKeks".to_owned(),
        Value::Array(keks_prefix.to_vec()),
    );
    Some(Value::Object(obj))
}

pub(crate) fn expand_and_sort_grant_targets<'a>(
    target: &GrantBatchTarget<'a>,
    state: &mut RematBatchState,
) -> Result<Vec<(usize, String, GrantTargetOp<'a>)>, SyncError> {
    let mut rotating: BTreeSet<String> = state.rotated_container_ids.clone();
    let mut scheduled: BTreeSet<String> = BTreeSet::new();
    let mut targets: Vec<(usize, String, GrantTargetOp<'a>)> =
        Vec::with_capacity(target.grants.len());
    for g in target.grants {
        let proj = state
            .projections_by_id
            .get(&g.container_id)
            .ok_or_else(|| {
                SyncError::Protocol(format!(
                    "missing projection for granted container '{}'",
                    g.container_id
                ))
            })?;
        let depth = proj
            .get("path")
            .and_then(Value::as_array)
            .map_or(0, Vec::len);
        if target.key_rotated || target.revoked_container_id == Some(g.container_id.as_str()) {
            let _ = rotating.insert(g.container_id.clone());
        }
        let _ = scheduled.insert(g.container_id.clone());
        targets.push((
            depth,
            g.container_id.clone(),
            GrantTargetOp::Grant(g.access_level.as_str()),
        ));
    }
    if !rotating.is_empty() {
        let mut to_insert: Vec<(usize, String, Option<Value>)> = Vec::new();
        for g in target.grants {
            let Some(proj) = state.projections_by_id.get(&g.container_id) else {
                continue;
            };
            let Some(path) = proj.get("path").and_then(Value::as_array) else {
                continue;
            };
            if path.len() < 3 {
                continue;
            }
            let Some(anc_idx) = path
                .iter()
                .take(path.len().saturating_sub(1))
                .position(|bundle| {
                    bundle
                        .get("state")
                        .and_then(|s| s.get("containerId"))
                        .and_then(Value::as_str)
                        .is_some_and(|id| rotating.contains(id))
                })
            else {
                continue;
            };
            for (mid_idx, bundle) in path
                .iter()
                .enumerate()
                .take(path.len() - 1)
                .skip(anc_idx + 1)
            {
                let Some(mid_id) = bundle
                    .get("state")
                    .and_then(|s| s.get("containerId"))
                    .and_then(Value::as_str)
                else {
                    continue;
                };
                if scheduled.insert(mid_id.to_owned()) {
                    let synth = if state.projections_by_id.contains_key(mid_id) {
                        None
                    } else {
                        synthesize_prefix_projection(proj, mid_idx, mid_id)
                    };
                    let _ = rotating.insert(mid_id.to_owned());
                    to_insert.push((mid_idx + 1, mid_id.to_owned(), synth));
                }
            }
        }
        for (depth, mid_id, synth) in to_insert {
            if let Some(proj) = synth {
                let _ = state.projections_by_id.insert(mid_id.clone(), proj);
            }
            targets.push((depth, mid_id, GrantTargetOp::IntermediateRekey));
        }
    }
    tearleads_core::canonical::sort_stable_by(&mut targets, |a, b| {
        a.0.cmp(&b.0).then_with(|| a.1.cmp(&b.1))
    });
    Ok(targets)
}
