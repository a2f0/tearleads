//! Internal page-verification walk, Merkle persistence, and wire parsing for
//! principal policy history.

use serde_json::{Value, json};
use tearleads_client::ports::StoragePort;
use tearleads_client::repos::checkpoints::{
    PrincipalPolicyPin, advance_principal_policy_checkpoint,
};
use tearleads_client::repos::principal_history::{
    PrincipalHistoryEntry, PrincipalHistoryPrefix, PrincipalHistoryProofNode,
    PrincipalHistoryStage, save_principal_history_prefix, save_principal_history_stage,
    write_principal_history_entries, write_principal_history_nodes,
};
use tearleads_client::repos::run_in_savepoint;
use tearleads_core::keying::principal::history::{
    HistoryIndex, HistoryPageFailure, HistoryPageInput, verify_history_page,
};
use tearleads_core::keying::principal::history_index_leaf;
use tearleads_core::keying::principal::policy::PolicyChainPrincipal;
use tearleads_core::keying::{
    JsValue, KeyingRefusal, KeyingVerificationCode, Obligations, read_artifact, read_artifacts,
};

use super::policy_history::{VerifiedPrincipalHistorySummary, principal_history_scope_id};
use super::policy_types::PrincipalHeadRef;
use super::wire::{opt_u64, req_array, req_non_empty_str, req_obj, req_u64};
use crate::sync::principal_sync::PrincipalPolicySignerKey;
use crate::sync::{
    SyncError, artifact_from_json, artifact_undefined, hex_lower, is_sha256_hex, verify_obligations,
};

const DEFAULT_IDENTITY_BUNDLE_FORMAT: i64 = 1;

pub(super) struct HistoryWalkState {
    pub(super) previous_entry: Option<Value>,
    pub(super) latest_authority: Option<Value>,
    pub(super) index: HistoryIndex,
    pub(super) leaf_entries: Vec<(String, Value)>,
    pub(super) pages_fetched: usize,
}

impl HistoryWalkState {
    pub(super) fn new() -> Self {
        Self {
            previous_entry: None,
            latest_authority: None,
            index: HistoryIndex::default(),
            leaf_entries: Vec::new(),
            pages_fetched: 0,
        }
    }
}

pub(super) struct VerifiedPageSlice {
    pub(super) entries: Vec<Value>,
    pub(super) next_after_version: Option<u64>,
    pub(super) current_state: Value,
}

pub(super) struct WalkPageContext<'a> {
    pub(super) principal_type: &'a str,
    pub(super) principal_id: &'a str,
    pub(super) signers: &'a [PrincipalPolicySignerKey],
    pub(super) external_authority: Option<&'a Value>,
    pub(super) expected_references: &'a [PrincipalHeadRef],
    pub(super) checkpoint_json: Option<&'a Value>,
    pub(super) more: bool,
}

pub(super) fn walk_and_verify_page(
    walk: &mut HistoryWalkState,
    entries: &[Value],
    ctx: &WalkPageContext<'_>,
) -> Result<(), SyncError> {
    if entries.is_empty() {
        return Err(SyncError::Protocol(
            "principal history page contained zero entries".to_owned(),
        ));
    }
    let prev_art = opt_artifact(walk.previous_entry.as_ref())?;
    let auth_art = opt_artifact(walk.latest_authority.as_ref())?;
    let entries_art = artifact_from_json(&Value::Array(entries.to_vec()))?;
    let signers_art = artifact_from_json(&Value::Array(
        ctx.signers
            .iter()
            .map(|s| json!({ "userId": s.user_id, "signingKeyFingerprint": s.signing_key_fingerprint }))
            .collect(),
    ))?;
    let ext_art = opt_artifact(ctx.external_authority)?;
    let refs_art = if ctx.expected_references.is_empty() {
        artifact_undefined()
    } else {
        artifact_from_json(&Value::Array(
            ctx.expected_references
                .iter()
                .map(PrincipalHeadRef::to_json)
                .collect(),
        ))?
    };
    let cp_art = opt_artifact(ctx.checkpoint_json)?;

    let has_prev = walk.previous_entry.is_some();
    let has_auth = walk.latest_authority.is_some();
    let has_cp = ctx.checkpoint_json.is_some();
    let pks: Vec<Vec<u8>> = ctx
        .signers
        .iter()
        .map(|s| s.signing_public_key.clone())
        .collect();
    let mut obligations = Obligations::new();
    let index_clone = walk.index.clone();

    let accepted = read_artifacts(
        [
            (Some(&prev_art), "previous"),
            (Some(&auth_art), "latestAuthority"),
            (Some(&entries_art), "entries"),
            (Some(&signers_art), "signers"),
            (Some(&ext_art), "externalAuthority"),
            (Some(&refs_art), "references"),
            (Some(&cp_art), "checkpoint"),
        ],
        |[
            prev_js,
            auth_js,
            entries_js,
            signers_js,
            ext_js,
            refs_js,
            cp_js,
        ]| {
            let entry_vec: Vec<JsValue<'_>> = entries_js
                .as_array()
                .map(|arr| arr.iter().collect())
                .unwrap_or_default();
            let input = HistoryPageInput {
                principal: PolicyChainPrincipal {
                    principal_type: Some(ctx.principal_type),
                    principal_id: Some(ctx.principal_id),
                },
                previous: has_prev.then_some(prev_js),
                latest_authority: has_auth.then_some(auth_js),
                entries: Some(&entry_vec),
                signers: signers_js,
                signer_public_keys: &pks,
                detached_signer_keys: None,
                external_authority: ext_js,
                references: refs_js,
                checkpoint: has_cp.then_some(cp_js),
                index: Some(index_clone),
                more: ctx.more,
            };
            verify_history_page(&input, &mut obligations).map_err(|err| match err {
                HistoryPageFailure::Malformed(m) => KeyingRefusal::verification(
                    KeyingVerificationCode::InvalidShape,
                    format!("malformed history state: {}", m.0),
                ),
                HistoryPageFailure::Refused(r) => r.refusal,
            })
        },
    )??;
    verify_obligations(&obligations)?;
    record_verified_page_entries(
        walk,
        entries,
        accepted.walk.latest_authority_entry,
        accepted.index,
    )
}

fn record_verified_page_entries(
    walk: &mut HistoryWalkState,
    entries: &[Value],
    latest_authority_entry: Option<usize>,
    next_index: Option<HistoryIndex>,
) -> Result<(), SyncError> {
    for (idx, entry) in entries.iter().enumerate() {
        let state_val = entry.get("state").ok_or_else(|| {
            SyncError::Protocol("verified history entry missing state".to_owned())
        })?;
        let state_art = artifact_from_json(state_val)?;
        let leaf = read_artifact(Some(&state_art), "state", history_index_leaf)??;
        walk.leaf_entries.push((hex_lower(&leaf), entry.clone()));
        if latest_authority_entry == Some(idx) {
            walk.latest_authority = state_val.get("externalAuthority").cloned();
        }
    }
    walk.previous_entry = entries.last().cloned();
    if let Some(index) = next_index {
        walk.index = index;
    }
    walk.pages_fetched += 1;
    Ok(())
}

pub(super) struct FinalizeHistoryContext<'a> {
    pub(super) organization_id: &'a str,
    pub(super) principal_type: &'a str,
    pub(super) principal_id: &'a str,
    pub(super) current_state: &'a Value,
    pub(super) existing_pin: &'a PrincipalPolicyPin,
    pub(super) now_iso: &'a str,
    pub(super) now_epoch_ms: i64,
    pub(super) stage_id_opt: Option<&'a str>,
}

pub(super) fn finalize_verified_history<S: StoragePort + ?Sized>(
    storage: &mut S,
    walk: &mut HistoryWalkState,
    ctx: &FinalizeHistoryContext<'_>,
) -> Result<VerifiedPrincipalHistorySummary, SyncError> {
    let head = parse_head_from_state(ctx.current_state)?;
    assert_no_checkpoint_rollback(&head, ctx.existing_pin)?;
    let tree_size = u64::try_from(walk.leaf_entries.len())
        .map_err(|_| SyncError::Protocol("principal history leaf count exceeds u64".to_owned()))?;
    if tree_size != head.version {
        return Err(SyncError::Protocol(format!(
            "verified principal history leaf count {tree_size} != head version {}",
            head.version
        )));
    }
    let root_digest = walk.index.root().ok_or_else(|| {
        SyncError::Protocol("verified principal history index has no root".to_owned())
    })?;
    let root_hex = hex_lower(&root_digest);
    let scope_id = principal_history_scope_id(ctx.principal_type, ctx.principal_id);
    let version_i64 = i64::try_from(head.version)
        .map_err(|_| SyncError::Protocol("principal head version exceeds i64".to_owned()))?;

    let (entry_rows, node_rows) = build_history_index_rows(walk, &scope_id, ctx.organization_id)?;
    let head_json = serde_json::to_string(&head.to_json())
        .map_err(|e| SyncError::Protocol(format!("serialize head failed: {e}")))?;
    let current_json = serde_json::to_string(ctx.current_state)
        .map_err(|e| SyncError::Protocol(format!("serialize currentState failed: {e}")))?;
    let progress = format!("v{}:{root_hex}", head.version);
    let stage = ctx.stage_id_opt.map(|stage_id| PrincipalHistoryStage {
        id: stage_id.to_owned(),
        organization_id: ctx.organization_id.to_owned(),
        scope_id: scope_id.clone(),
        identity_bundle_format: DEFAULT_IDENTITY_BUNDLE_FORMAT,
        current_json: current_json.clone(),
        after_version: version_i64,
        complete: true,
        touched_at: ctx.now_epoch_ms,
        progress: progress.clone(),
        root_hash: Some(root_hex.clone()),
    });
    let prefix = PrincipalHistoryPrefix {
        scope_id: scope_id.clone(),
        organization_id: ctx.organization_id.to_owned(),
        version: version_i64,
        identity_bundle_format: DEFAULT_IDENTITY_BUNDLE_FORMAT,
        head_json,
        current_json,
        progress,
        root_hash: Some(root_hex.clone()),
    };

    run_in_savepoint(storage, "finalize_verified_history", |tx| {
        write_principal_history_entries(tx, &entry_rows)?;
        write_principal_history_nodes(tx, &scope_id, ctx.organization_id, &node_rows, &[])?;
        if let Some(stage_row) = &stage {
            save_principal_history_stage(tx, stage_row, None)?;
        }
        let _saved = save_principal_history_prefix(tx, &prefix, false)?;
        let _cp = advance_principal_policy_checkpoint(
            tx,
            ctx.principal_type,
            ctx.principal_id,
            ctx.organization_id,
            version_i64,
            &head.state_hash,
            ctx.now_iso,
        )?;
        Ok(())
    })?;

    Ok(VerifiedPrincipalHistorySummary {
        scope_id,
        head,
        index_root_hash: root_hex,
        tree_size,
        pages_fetched: walk.pages_fetched,
    })
}

pub(super) fn parse_policy_page(
    body: &Value,
    expected_after: u64,
    known_current_state: Option<&Value>,
) -> Result<VerifiedPageSlice, SyncError> {
    let ctx = "principal_policy_page";
    let root = req_obj(body, ctx)?;
    let current_state = match root.get("currentState") {
        Some(Value::Null) => known_current_state.cloned().ok_or_else(|| {
            SyncError::Protocol(
                "currentState was null without a client-held known state".to_owned(),
            )
        })?,
        Some(v) if v.is_object() => v.clone(),
        _ => {
            return Err(SyncError::Protocol(
                "principal_policy_page missing currentState".to_owned(),
            ));
        }
    };
    let current_projection = root
        .get("currentProjection")
        .filter(|v| v.is_array())
        .cloned()
        .ok_or_else(|| {
            SyncError::Protocol("principal_policy_page missing currentProjection".to_owned())
        })?;
    let current_grants = root
        .get("currentGrants")
        .filter(|v| v.is_array())
        .cloned()
        .ok_or_else(|| {
            SyncError::Protocol("principal_policy_page missing currentGrants".to_owned())
        })?;
    let prev_arr = req_array(root, "previousStates", ctx)?;
    let next_after_version = match root.get("historyPage") {
        Some(hp_val) if !hp_val.is_null() => {
            let hp = req_obj(hp_val, "principal_policy_page.historyPage")?;
            let after = req_u64(hp, "afterVersion", "historyPage")?;
            if after != expected_after {
                return Err(SyncError::Protocol(format!(
                    "historyPage.afterVersion {after} != requested {expected_after}"
                )));
            }
            opt_u64(hp, "nextAfterVersion", "historyPage")?
        }
        _ => None,
    };
    let mut entries: Vec<Value> = prev_arr.to_vec();
    if next_after_version.is_none() {
        entries.push(json!({
            "state": current_state,
            "projection": current_projection,
            "grants": current_grants,
        }));
    }
    Ok(VerifiedPageSlice {
        entries,
        next_after_version,
        current_state,
    })
}

pub(super) fn validate_principal_kind(principal_type: &str) -> Result<(), SyncError> {
    if principal_type == "organization" || principal_type == "group" {
        Ok(())
    } else {
        Err(SyncError::Protocol(format!(
            "unsupported principal_type '{principal_type}'"
        )))
    }
}

pub(super) fn checkpoint_to_json(pin: &PrincipalPolicyPin) -> Option<Value> {
    match pin {
        PrincipalPolicyPin::Pinned {
            version,
            state_hash,
            ..
        } => Some(json!({ "version": version, "stateHash": state_hash })),
        PrincipalPolicyPin::OwnerOnly => None,
    }
}

pub(super) fn extract_state_hash(state: &Value) -> Result<String, SyncError> {
    let obj = req_obj(state, "principal_state")?;
    let hash = req_non_empty_str(obj, "stateHash", "principal_state")?;
    if !is_sha256_hex(&hash) {
        return Err(SyncError::Protocol(
            "principal_state.stateHash is not 64-hex".to_owned(),
        ));
    }
    Ok(hash)
}

fn build_history_index_rows(
    walk: &HistoryWalkState,
    scope_id: &str,
    organization_id: &str,
) -> Result<(Vec<PrincipalHistoryEntry>, Vec<PrincipalHistoryProofNode>), SyncError> {
    let entry_rows: Vec<PrincipalHistoryEntry> = walk
        .leaf_entries
        .iter()
        .map(|(leaf_hash, entry)| {
            Ok(PrincipalHistoryEntry {
                scope_id: scope_id.to_owned(),
                organization_id: organization_id.to_owned(),
                leaf_hash: leaf_hash.clone(),
                identity_bundle_format: DEFAULT_IDENTITY_BUNDLE_FORMAT,
                entry_json: serde_json::to_string(entry).map_err(|e| {
                    SyncError::Protocol(format!("failed to serialize history entry: {e}"))
                })?,
            })
        })
        .collect::<Result<_, SyncError>>()?;
    let node_rows: Vec<PrincipalHistoryProofNode> = walk
        .index
        .nodes()
        .iter()
        .map(|n| PrincipalHistoryProofNode {
            hash: hex_lower(&n.hash),
            left_hash: hex_lower(&n.left),
            right_hash: hex_lower(&n.right),
        })
        .collect();
    Ok((entry_rows, node_rows))
}

fn assert_no_checkpoint_rollback(
    head: &PrincipalHeadRef,
    existing_pin: &PrincipalPolicyPin,
) -> Result<(), SyncError> {
    if let PrincipalPolicyPin::Pinned {
        version,
        state_hash,
        ..
    } = existing_pin
    {
        let pinned_v = u64::try_from(*version).unwrap_or(0);
        if head.version < pinned_v {
            return Err(SyncError::Protocol(format!(
                "principal history rollback: fetched version {} < pinned {}",
                head.version, pinned_v
            )));
        }
        if head.version == pinned_v && head.state_hash != *state_hash {
            return Err(SyncError::Protocol(
                "principal history equivocation against pinned checkpoint".to_owned(),
            ));
        }
    }
    Ok(())
}

fn parse_head_from_state(state: &Value) -> Result<PrincipalHeadRef, SyncError> {
    let ctx = "principal_state";
    let obj = req_obj(state, ctx)?;
    Ok(PrincipalHeadRef {
        principal_type: req_non_empty_str(obj, "principalType", ctx)?,
        principal_id: req_non_empty_str(obj, "principalId", ctx)?,
        version: req_u64(obj, "version", ctx)?,
        key_epoch: req_u64(obj, "keyEpoch", ctx)?,
        state_hash: extract_state_hash(state)?,
        key_fingerprint: req_non_empty_str(obj, "keyFingerprint", ctx)?,
    })
}

fn opt_artifact(value: Option<&Value>) -> Result<tearleads_proto::v1::ArtifactJson, SyncError> {
    match value {
        Some(v) => artifact_from_json(v),
        None => Ok(artifact_undefined()),
    }
}
