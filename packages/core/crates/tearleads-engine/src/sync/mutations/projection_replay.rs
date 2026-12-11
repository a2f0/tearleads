//! Iterative, memoized container manifest chain verification delegating every
//! transition, authorization (`admin`/`write`), reference monotonicity, cycle,
//! and budget rule directly to `tearleads-core`'s
//! [`verify_container_access_manifest`].

use std::collections::{BTreeMap, BTreeSet};

use serde_json::{Value, json};
use tearleads_core::canonical::canonicalize_json;
use tearleads_core::keying::container::access::{Cited, ReferencedPrincipalKey};
use tearleads_core::keying::container::grants::{
    ContainerAccessManifestInput, verify_container_access_manifest,
};
use tearleads_core::keying::enums::ManagedPrincipalKind;
use tearleads_core::keying::read_artifacts;

use super::super::{SyncError, artifact_from_json, hex_lower};
use super::ack_verify::req_str;
use super::author::GroupPrincipalPolicyRef;
use super::projection_verify::{MAX_HISTORY_CHAIN_STEPS, verify_signed_access_bundle_event};
use super::wire_types::MAX_CONTAINER_PATH_LENGTH;
use crate::sync::document_sync_types::WriterKeyIdentity;

/// Total memoized verification step ceiling derived from server
/// `MAX_SAME_EPOCH_MANIFEST_HISTORY` (`1024`) across full `MAX_CONTAINER_PATH_LENGTH`
/// (`100`) paths so deep projections with long histories are never falsely refused.
const MAX_VERIFICATION_STEPS: usize = 1024 * MAX_CONTAINER_PATH_LENGTH;

/// Memoized verified facts for one container manifest bundle.
#[derive(Clone)]
pub(super) struct VerifiedContainerNode {
    pub(super) container_id: String,
    pub(super) organization_id: String,
    pub(super) parent_id: Option<String>,
    pub(super) parent_manifest_hash: Option<String>,
    pub(super) manifest_hash: String,
    pub(super) state: Value,
    pub(super) key_epoch: u32,
    pub(super) bundle_canonical: String,
}

/// Memo cache keyed by `manifestHash` shared across all path levels and across
/// all paths in a document projection so no manifest bundle is verified twice.
pub(super) type VerificationMemo = BTreeMap<String, VerifiedContainerNode>;

/// Iteratively verifies `target_hash` and every required predecessor / cited
/// parent manifest in `bundles_by_hash` using `tearleads-core`, memoizing
/// results by `manifestHash` and enforcing cycle and work-budget ceilings.
pub(super) fn verify_container_bundle_memoized(
    target_hash: &str,
    bundles_by_hash: &BTreeMap<String, &Value>,
    signer_public_keys: &BTreeMap<WriterKeyIdentity, Vec<u8>>,
    group_policies: &BTreeMap<String, GroupPrincipalPolicyRef>,
    memo: &mut VerificationMemo,
) -> Result<VerifiedContainerNode, SyncError> {
    let mut stack: Vec<(String, bool)> = vec![(target_hash.to_owned(), false)];
    let mut visiting: BTreeSet<String> = BTreeSet::new();
    let mut steps: usize = 0;

    while let Some((mh, expanded)) = stack.pop() {
        steps = steps.saturating_add(1);
        if steps > MAX_VERIFICATION_STEPS {
            return Err(SyncError::Crypto(
                "container manifest verification exceeded maximum work budget".to_owned(),
            ));
        }
        let bundle = bundles_by_hash.get(&mh).copied().ok_or_else(|| {
            SyncError::Crypto(format!("missing container manifest bundle for {mh}"))
        })?;
        if let Some(cached) = memo.get(&mh) {
            if canonical_value_string(bundle)? != cached.bundle_canonical {
                return Err(SyncError::Crypto(format!(
                    "conflicting container manifest bundle bytes for {mh}"
                )));
            }
            continue;
        }
        if !expanded {
            if visiting.len() >= MAX_HISTORY_CHAIN_STEPS || !visiting.insert(mh.clone()) {
                return Err(SyncError::Crypto(format!(
                    "container manifest dependency cycle or depth limit exceeded at {mh}"
                )));
            }
            stack.push((mh, true));
            for dep in immediate_dependency_hashes(bundle) {
                if !memo.contains_key(&dep) {
                    if visiting.contains(&dep) {
                        return Err(SyncError::Crypto(format!(
                            "container manifest dependency cycle involving {dep}"
                        )));
                    }
                    stack.push((dep, false));
                }
            }
            continue;
        }

        if let Some(missing_parent) = missing_prev_parent_hash(bundle, memo) {
            if visiting.contains(&missing_parent) {
                return Err(SyncError::Crypto(format!(
                    "container manifest dependency cycle involving {missing_parent}"
                )));
            }
            stack.push((mh, true));
            stack.push((missing_parent, false));
            continue;
        }

        let _ = visiting.remove(&mh);
        let node =
            verify_single_bundle_with_core(bundle, &mh, signer_public_keys, group_policies, memo)?;
        let _ = memo.insert(mh, node);
    }

    memo.get(target_hash).cloned().ok_or_else(|| {
        SyncError::Crypto(format!(
            "container manifest {target_hash} missing after verification"
        ))
    })
}

fn immediate_dependency_hashes(bundle: &Value) -> Vec<String> {
    let mut deps = Vec::new();
    let ev = bundle.get("event").and_then(|e| e.get("event"));
    let body = bundle.get("event").and_then(|e| e.get("body"));
    if let Some(prev) = ev
        .and_then(|e| e.get("previousManifestHash"))
        .and_then(Value::as_str)
    {
        deps.push(prev.to_owned());
    }
    if let Some(pmh) = body
        .and_then(|b| b.get("parentManifestHash"))
        .and_then(Value::as_str)
    {
        deps.push(pmh.to_owned());
    }
    deps
}

fn missing_prev_parent_hash(bundle: &Value, memo: &VerificationMemo) -> Option<String> {
    let prev_mh = bundle
        .get("event")
        .and_then(|e| e.get("event"))
        .and_then(|e| e.get("previousManifestHash"))
        .and_then(Value::as_str)?;
    let prev = memo.get(prev_mh)?;
    let pmh = prev.parent_manifest_hash.as_deref()?;
    (!memo.contains_key(pmh)).then(|| pmh.to_owned())
}

fn verify_single_bundle_with_core(
    bundle: &Value,
    expected_hash: &str,
    signer_public_keys: &BTreeMap<WriterKeyIdentity, Vec<u8>>,
    group_policies: &BTreeMap<String, GroupPrincipalPolicyRef>,
    memo: &VerificationMemo,
) -> Result<VerifiedContainerNode, SyncError> {
    let (raw_event, raw_body, raw_manifest, claimed_hash, claimed_state, event_hash) =
        verify_signed_access_bundle_event(bundle, "container", signer_public_keys)?;
    if claimed_hash != expected_hash {
        return Err(SyncError::Crypto(
            "container bundle manifestHash disagrees with lookup hash".to_owned(),
        ));
    }
    let signer_user_id = req_str(raw_event, "signerUserId", "container event")?;
    let event_type = req_str(raw_body, "eventType", "container event body")?;
    let prev_node = match raw_event
        .get("previousManifestHash")
        .and_then(Value::as_str)
    {
        Some(prev_mh) => Some(memo.get(prev_mh).ok_or_else(|| {
            SyncError::Crypto(format!(
                "{event_type} missing verified predecessor {prev_mh}"
            ))
        })?),
        None => None,
    };

    let (prev_manifest_json, prev_path_json, parent_path_json, dest_path_json) =
        build_core_path_inputs(
            event_type,
            raw_body,
            prev_node,
            signer_user_id,
            group_policies,
            memo,
        )?;
    let body_members_json = build_create_body_members(raw_body, signer_user_id, group_policies);
    let derived_state_str = invoke_core_container_verifier(
        raw_body,
        &json!({ "eventHash": event_hash, "event": raw_event }),
        &prev_manifest_json,
        &prev_path_json,
        &parent_path_json,
        &dest_path_json,
        &body_members_json,
        claimed_hash,
        raw_manifest,
    )?;
    let derived_state: Value = serde_json::from_str(&derived_state_str)
        .map_err(|err| SyncError::Protocol(format!("failed to parse verified state: {err}")))?;
    if derived_state != *claimed_state {
        return Err(SyncError::Crypto(
            "served container bundle state disagrees with tearleads-core derived state".to_owned(),
        ));
    }

    let key_epoch = compute_verified_key_epoch(event_type, prev_node)?;
    let container_id = req_str(&derived_state, "containerId", "verified state")?.to_owned();
    let organization_id = req_str(&derived_state, "organizationId", "verified state")?.to_owned();
    let parent_id = derived_state
        .get("parentContainerId")
        .and_then(Value::as_str)
        .map(str::to_owned);
    let parent_manifest_hash = derived_state
        .get("parentManifestHash")
        .and_then(Value::as_str)
        .map(str::to_owned);
    Ok(VerifiedContainerNode {
        container_id,
        organization_id,
        parent_id,
        parent_manifest_hash,
        manifest_hash: claimed_hash.to_owned(),
        state: derived_state,
        key_epoch,
        bundle_canonical: canonical_value_string(bundle)?,
    })
}

fn build_core_path_inputs(
    event_type: &str,
    raw_body: &Value,
    prev_node: Option<&VerifiedContainerNode>,
    signer_user_id: &str,
    group_policies: &BTreeMap<String, GroupPrincipalPolicyRef>,
    memo: &VerificationMemo,
) -> Result<(Value, Value, Value, Value), SyncError> {
    if event_type == "container.create" {
        let parent_path = match raw_body.get("parentManifestHash").and_then(Value::as_str) {
            Some(pmh) => Value::Array(collect_ancestor_path_entries(
                pmh,
                signer_user_id,
                group_policies,
                memo,
            )?),
            None => Value::Null,
        };
        return Ok((Value::Null, Value::Null, parent_path, Value::Null));
    }
    let prev = prev_node.ok_or_else(|| {
        SyncError::Crypto(format!(
            "{event_type} requires a verified predecessor manifest"
        ))
    })?;
    let prev_manifest = json!({ "manifestHash": prev.manifest_hash, "state": prev.state });
    let anc_mh = match event_type {
        "container.rekey" | "container.revoke" => {
            raw_body.get("parentManifestHash").and_then(Value::as_str)
        }
        _ => prev.parent_manifest_hash.as_deref(),
    };
    let mut prev_path = match anc_mh {
        Some(pmh) => collect_ancestor_path_entries(pmh, signer_user_id, group_policies, memo)?,
        None => Vec::new(),
    };
    prev_path.push(path_entry_json(prev, signer_user_id, group_policies));
    let dest_path = if event_type == "container.move" {
        let dest_mh = req_str(raw_body, "parentManifestHash", "container.move body")?;
        Value::Array(collect_ancestor_path_entries(
            dest_mh,
            signer_user_id,
            group_policies,
            memo,
        )?)
    } else {
        Value::Null
    };
    Ok((
        prev_manifest,
        Value::Array(prev_path),
        Value::Null,
        dest_path,
    ))
}

fn collect_ancestor_path_entries(
    leaf_parent_hash: &str,
    signer_user_id: &str,
    group_policies: &BTreeMap<String, GroupPrincipalPolicyRef>,
    memo: &VerificationMemo,
) -> Result<Vec<Value>, SyncError> {
    let mut chain = Vec::new();
    let mut seen = BTreeSet::new();
    let mut cursor = Some(leaf_parent_hash);
    while let Some(mh) = cursor {
        if !seen.insert(mh.to_owned()) || chain.len() >= MAX_HISTORY_CHAIN_STEPS {
            return Err(SyncError::Crypto(
                "ancestor manifest parent chain cycle or depth limit exceeded".to_owned(),
            ));
        }
        let node = memo
            .get(mh)
            .ok_or_else(|| SyncError::Crypto(format!("missing verified ancestor manifest {mh}")))?;
        chain.push(path_entry_json(node, signer_user_id, group_policies));
        cursor = node.parent_manifest_hash.as_deref();
    }
    chain.reverse();
    Ok(chain)
}

pub(super) fn path_entry_json(
    node: &VerifiedContainerNode,
    signer_user_id: &str,
    group_policies: &BTreeMap<String, GroupPrincipalPolicyRef>,
) -> Value {
    let principals: Vec<Value> = node
        .state
        .get("referencedPrincipalHeads")
        .and_then(Value::as_array)
        .map(|heads| {
            heads
                .iter()
                .filter_map(|h| {
                    let pt = h.get("principalType")?.as_str()?;
                    let pid = h.get("principalId")?.as_str()?;
                    let is_mem = group_policies
                        .get(pid)
                        .is_some_and(|p| p.member_user_ids.iter().any(|u| u == signer_user_id));
                    Some(json!([pt, pid, is_mem]))
                })
                .collect()
        })
        .unwrap_or_default();
    json!({
        "manifestHash": node.manifest_hash,
        "state": node.state,
        "principals": principals,
    })
}

fn build_create_body_members(
    raw_body: &Value,
    signer_user_id: &str,
    group_policies: &BTreeMap<String, GroupPrincipalPolicyRef>,
) -> Value {
    let Some(heads) = raw_body
        .get("referencedPrincipalHeads")
        .and_then(Value::as_array)
    else {
        return Value::Array(Vec::new());
    };
    let members: Vec<Value> = heads
        .iter()
        .filter_map(|h| {
            let pt = h.get("principalType")?.as_str()?;
            let pid = h.get("principalId")?.as_str()?;
            let is_mem = group_policies
                .get(pid)
                .is_some_and(|p| p.member_user_ids.iter().any(|u| u == signer_user_id));
            is_mem.then(|| json!({ "principalType": pt, "principalId": pid }))
        })
        .collect();
    Value::Array(members)
}

#[allow(clippy::too_many_arguments)]
fn invoke_core_container_verifier(
    raw_body: &Value,
    ev_ev: &Value,
    prev_manifest: &Value,
    prev_path: &Value,
    parent_path: &Value,
    dest_path: &Value,
    body_members_json: &Value,
    expected_hash: &str,
    raw_manifest: &Value,
) -> Result<String, SyncError> {
    let body_art = artifact_from_json(raw_body)?;
    let ev_art = artifact_from_json(ev_ev)?;
    let prev_art = artifact_from_json(prev_manifest)?;
    let prev_p_art = artifact_from_json(prev_path)?;
    let parent_p_art = artifact_from_json(parent_path)?;
    let dest_p_art = artifact_from_json(dest_path)?;
    let man_art = artifact_from_json(raw_manifest)?;
    let members_art = artifact_from_json(body_members_json)?;
    let null_art = artifact_from_json(&Value::Null)?;

    let (state_str, verified_hash) = read_artifacts(
        [
            (Some(&body_art), "body"),
            (Some(&ev_art), "eventEvidence"),
            (Some(&prev_art), "previousManifest"),
            (Some(&prev_p_art), "previousContainerPath"),
            (Some(&parent_p_art), "parentContainerPath"),
            (Some(&dest_p_art), "destinationParentContainerPath"),
            (Some(&man_art), "manifest"),
            (Some(&members_art), "bodyMembers"),
            (Some(&null_art), "principalPolicies"),
        ],
        |[
            body,
            event,
            prev,
            prev_p,
            parent_p,
            dest_p,
            manifest,
            members_v,
            policies,
        ]| {
            let body_members: Vec<ReferencedPrincipalKey<'_>> = members_v
                .as_array()
                .map(|arr| {
                    arr.iter()
                        .filter_map(|m| {
                            let rec = m.as_record()?;
                            let pt = rec.get("principalType").well_formed_str()?;
                            let kind = ManagedPrincipalKind::parse(pt)?;
                            let pid = rec.get("principalId").as_string()?;
                            Some(ReferencedPrincipalKey {
                                principal_type: kind,
                                principal_id: pid,
                            })
                        })
                        .collect()
                })
                .unwrap_or_default();
            let verified = verify_container_access_manifest(&ContainerAccessManifestInput {
                body,
                event,
                previous_manifest: prev,
                previous_container_path: prev_p,
                parent_container_path: parent_p,
                destination_parent_container_path: dest_p,
                body_members: &body_members,
                expected_manifest_hash: Cited::Text(expected_hash),
                manifest,
                checkpoint: None,
                principal_policies: policies,
            })?;
            let state_str = verified
                .derived
                .state
                .draft()
                .guard("state")?
                .to_canonical_string();
            Ok((state_str, hex_lower(&verified.manifest_hash)))
        },
    )??;
    if verified_hash != expected_hash {
        return Err(SyncError::Crypto(
            "verified container manifestHash mismatch".to_owned(),
        ));
    }
    Ok(state_str)
}

fn compute_verified_key_epoch(
    event_type: &str,
    prev: Option<&VerifiedContainerNode>,
) -> Result<u32, SyncError> {
    match event_type {
        "container.create" => Ok(1),
        "container.grant" | "container.recite" => prev
            .map(|p| p.key_epoch)
            .ok_or_else(|| SyncError::Crypto(format!("{event_type} missing predecessor"))),
        "container.rekey" | "container.revoke" | "container.move" => prev
            .ok_or_else(|| SyncError::Crypto(format!("{event_type} missing predecessor")))?
            .key_epoch
            .checked_add(1)
            .ok_or_else(|| SyncError::Protocol("container key epoch overflow".to_owned())),
        other => Err(SyncError::Crypto(format!(
            "unsupported container eventType {other}"
        ))),
    }
}

fn canonical_value_string(val: &Value) -> Result<String, SyncError> {
    let raw = serde_json::to_string(val)
        .map_err(|err| SyncError::Protocol(format!("failed to serialize bundle: {err}")))?;
    canonicalize_json(&raw)
        .map_err(|err| SyncError::Protocol(format!("failed to canonicalize bundle: {err}")))
}
