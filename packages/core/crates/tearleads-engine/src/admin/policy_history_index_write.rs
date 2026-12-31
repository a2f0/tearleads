//! Shared persistence of verified principal policy history indexes
//! (`principal_history_entries`, `principal_history_nodes`, format-v2
//! `principal_history_prefixes`) and `organization_policy_directories` across
//! registration, local mutations, background warmup, and history walks.

use serde_json::Value;
use tearleads_client::ports::StoragePort;
use tearleads_client::repos::RepoError;
use tearleads_client::repos::principal_history::{
    OrganizationPolicyDirectoryRow, PrincipalHistoryEntry, PrincipalHistoryPrefix,
    PrincipalHistoryProofNode, get_principal_history_prefix, save_principal_history_prefix,
    write_organization_policy_directories, write_principal_history_entries,
    write_principal_history_nodes,
};
use tearleads_core::keying::principal::history::HistoryIndex;
use tearleads_core::keying::principal::{
    history_index_leaf, principal_state_payload_ciphertext_hash,
};
use tearleads_core::keying::read_artifact;
use tearleads_core::transparency::digest_from_hex;

use super::policy_history::parse::{
    CurrentBundleRef, VerifiedHistoryEntryRef, parse_head_from_state,
};
use super::policy_history::principal_history_scope_id;
use super::policy_history_bundle::encode_prefix_current_json;
use super::policy_history_resume::{
    encode_history_prefix_progress_v2, parse_history_prefix_progress_v2,
};
use super::policy_types::PrincipalHeadRef;
use crate::sync::{SyncError, artifact_from_json, hex_lower};

const DEFAULT_IDENTITY_BUNDLE_FORMAT: i64 = 1;

/// Input for [`persist_verified_policy_history_index`].
#[derive(Debug)]
pub struct PersistPolicyHistoryIndexInput<'a> {
    /// Owning organization identifier.
    pub organization_id: &'a str,
    /// `"organization"` or `"group"`.
    pub principal_type: &'a str,
    /// Principal identifier.
    pub principal_id: &'a str,
    /// Complete verified `{ state, projection, grants }` entries from v1..=vN.
    pub entries: &'a [Value],
    /// Normalized verified `currentBundle` JSON (if payload & envelopes are held).
    pub current_bundle: Option<&'a Value>,
    /// Verified `currentPayload.ciphertext` (for writing `organization_policy_directories`).
    pub current_payload_ciphertext: Option<&'a str>,
    /// Rewrite all entries and replace any existing prefix row (e.g. after detecting cache damage).
    pub force_full_rewrite: bool,
}

/// Persists a verified policy history into `principal_history_entries`,
/// `principal_history_nodes`, format-v2 `principal_history_prefixes`, and (for
/// organizations) `organization_policy_directories` inside the caller's
/// active SQLite transaction/savepoint.
///
/// Extends an existing format-v2 prefix incrementally (writing only newly
/// appended entries and delta Merkle nodes) whenever one is present at a
/// matching earlier version.
///
/// # Errors
/// Returns [`SyncError`] on malformed entry JSON or storage error.
pub fn persist_verified_policy_history_index<S: StoragePort + ?Sized>(
    tx: &mut S,
    input: &PersistPolicyHistoryIndexInput<'_>,
) -> Result<(), SyncError> {
    let Some(last_entry) = input.entries.last() else {
        return Ok(());
    };
    let last_state = last_entry
        .get("state")
        .ok_or_else(|| SyncError::protocol("verified history entry missing state"))?;
    let head = parse_head_from_state(last_state)?;
    let entry_count = u64::try_from(input.entries.len())
        .map_err(|_| SyncError::protocol("verified history entry count exceeds u64"))?;
    if entry_count != head.version {
        return Err(SyncError::Protocol(format!(
            "verified history entry count {entry_count} != head version {}",
            head.version
        )));
    }
    let scope_id = principal_history_scope_id(input.principal_type, input.principal_id);
    let version_i64 = i64::try_from(head.version)
        .map_err(|_| SyncError::protocol("principal head version exceeds i64"))?;
    let head_json = serde_json::to_string(&head.to_json())
        .map_err(|e| SyncError::Protocol(format!("serialize head failed: {e}")))?;
    let prefix_current_json = encode_prefix_current_json(
        &head,
        input.current_bundle.map(CurrentBundleRef::from_verified),
    )?;

    let existing = get_principal_history_prefix(tx, &scope_id)?;
    match select_incremental_index_base(
        existing.as_ref(),
        input,
        &head_json,
        &prefix_current_json,
        head.version,
    )? {
        IndexWritePlan::SkipAll => {}
        IndexWritePlan::UpdatePrefixMetadataOnly { root_hex, progress } => {
            let prefix = PrincipalHistoryPrefix {
                scope_id: scope_id.clone(),
                organization_id: input.organization_id.to_owned(),
                version: version_i64,
                identity_bundle_format: DEFAULT_IDENTITY_BUNDLE_FORMAT,
                head_json,
                current_json: prefix_current_json,
                progress,
                root_hash: Some(root_hex),
            };
            let _saved = save_principal_history_prefix(tx, &prefix, true)?;
        }
        IndexWritePlan::Append {
            index,
            start_idx,
            replaces_rejected,
        } => append_history_index_rows(
            tx,
            input,
            HistoryIndexAppendPlan {
                scope_id: &scope_id,
                head: &head,
                version_i64,
                head_json,
                prefix_current_json,
                index,
                start_idx,
                replaces_rejected,
            },
        )?,
    }

    let expected_payload_hash = last_state
        .get("payloadCiphertextHash")
        .and_then(Value::as_str);
    persist_organization_directory_if_applicable(
        tx,
        input.organization_id,
        input.principal_type,
        version_i64,
        &head.state_hash,
        expected_payload_hash,
        input.current_payload_ciphertext,
    )
}

struct HistoryIndexAppendPlan<'a> {
    scope_id: &'a str,
    head: &'a PrincipalHeadRef,
    version_i64: i64,
    head_json: String,
    prefix_current_json: String,
    index: HistoryIndex,
    start_idx: usize,
    replaces_rejected: bool,
}

fn append_history_index_rows<S: StoragePort + ?Sized>(
    tx: &mut S,
    input: &PersistPolicyHistoryIndexInput<'_>,
    mut plan: HistoryIndexAppendPlan<'_>,
) -> Result<(), SyncError> {
    let mut entry_rows = Vec::with_capacity(input.entries.len().saturating_sub(plan.start_idx));
    let mut last_leaf_hex = String::new();
    for entry in input.entries.iter().skip(plan.start_idx) {
        let leaf = compute_entry_leaf(VerifiedHistoryEntryRef::from_verified(entry))?;
        plan.index.append(leaf);
        last_leaf_hex = hex_lower(&leaf);
        entry_rows.push(PrincipalHistoryEntry {
            scope_id: plan.scope_id.to_owned(),
            organization_id: input.organization_id.to_owned(),
            leaf_hash: last_leaf_hex.clone(),
            identity_bundle_format: DEFAULT_IDENTITY_BUNDLE_FORMAT,
            entry_json: serde_json::to_string(entry).map_err(|e| {
                SyncError::Protocol(format!("failed to serialize history entry: {e}"))
            })?,
        });
    }
    let root_digest = plan
        .index
        .root()
        .ok_or_else(|| SyncError::protocol("verified policy history index has no root"))?;
    let root_hex = hex_lower(&root_digest);
    let node_rows: Vec<PrincipalHistoryProofNode> = plan
        .index
        .nodes()
        .iter()
        .map(|n| PrincipalHistoryProofNode {
            hash: hex_lower(&n.hash),
            left_hash: hex_lower(&n.left),
            right_hash: hex_lower(&n.right),
        })
        .collect();
    let latest_authority = input
        .entries
        .iter()
        .rev()
        .find_map(|entry| {
            entry
                .pointer("/state/externalAuthority")
                .filter(|v| v.is_object())
        })
        .map(PrincipalHeadRef::from_json)
        .transpose()?;
    let progress = encode_history_prefix_progress_v2(
        plan.head,
        &root_hex,
        &last_leaf_hex,
        plan.index.frontier(),
        latest_authority.as_ref(),
    )?;
    let prefix = PrincipalHistoryPrefix {
        scope_id: plan.scope_id.to_owned(),
        organization_id: input.organization_id.to_owned(),
        version: plan.version_i64,
        identity_bundle_format: DEFAULT_IDENTITY_BUNDLE_FORMAT,
        head_json: plan.head_json,
        current_json: plan.prefix_current_json,
        progress,
        root_hash: Some(root_hex),
    };
    write_principal_history_entries(tx, &entry_rows)?;
    write_principal_history_nodes(tx, plan.scope_id, input.organization_id, &node_rows, &[])?;
    let _saved = save_principal_history_prefix(tx, &prefix, plan.replaces_rejected)?;
    Ok(())
}

/// Writes the verified organization directory payload row into
/// `organization_policy_directories` when `principal_type == "organization"`
/// and `payload_ciphertext` matches `expected_payload_ciphertext_hash`.
pub(crate) fn persist_organization_directory_if_applicable<S: StoragePort + ?Sized>(
    tx: &mut S,
    organization_id: &str,
    principal_type: &str,
    version: i64,
    state_hash: &str,
    expected_payload_ciphertext_hash: Option<&str>,
    payload_ciphertext: Option<&str>,
) -> Result<(), SyncError> {
    if principal_type != "organization" {
        return Ok(());
    }
    let Some(ciphertext) = payload_ciphertext.filter(|ct| !ct.is_empty()) else {
        return Ok(());
    };
    let Some(expected_hash) = expected_payload_ciphertext_hash else {
        return Ok(());
    };
    let actual_hash = hex_lower(&principal_state_payload_ciphertext_hash(ciphertext));
    if actual_hash != expected_hash {
        return Ok(());
    }
    write_organization_policy_directories(
        tx,
        &[OrganizationPolicyDirectoryRow {
            organization_id: organization_id.to_owned(),
            version,
            state_hash: state_hash.to_owned(),
            payload_ciphertext_hash: actual_hash,
            ciphertext: ciphertext.to_owned(),
        }],
    )?;
    Ok(())
}

enum IndexWritePlan {
    SkipAll,
    UpdatePrefixMetadataOnly {
        root_hex: String,
        progress: String,
    },
    Append {
        index: HistoryIndex,
        start_idx: usize,
        replaces_rejected: bool,
    },
}

fn select_incremental_index_base(
    existing: Option<&tearleads_client::repos::principal_history::PrincipalHistoryPrefix>,
    input: &PersistPolicyHistoryIndexInput<'_>,
    head_json: &str,
    prefix_current_json: &str,
    target_version: u64,
) -> Result<IndexWritePlan, SyncError> {
    let full_rewrite = |replaces_rejected: bool| IndexWritePlan::Append {
        index: HistoryIndex::default(),
        start_idx: 0,
        replaces_rejected,
    };
    if input.force_full_rewrite {
        return Ok(full_rewrite(true));
    }
    let Some(prev) = existing else {
        return Ok(full_rewrite(false));
    };
    let Some(parsed) = parse_history_prefix_progress_v2(&prev.progress) else {
        return Ok(full_rewrite(true));
    };
    if prev.organization_id != input.organization_id
        || prev.root_hash.as_deref() != Some(parsed.root_hash.as_str())
    {
        return Ok(full_rewrite(true));
    }
    let Some(expected_root) = digest_from_hex(&parsed.root_hash) else {
        return Ok(full_rewrite(true));
    };
    if HistoryIndex::of(parsed.frontier.clone()).root() != Some(expected_root) {
        return Ok(full_rewrite(true));
    }
    if parsed.version == target_version {
        let same_payload = prev.head_json == head_json && prev.current_json == prefix_current_json;
        if same_payload {
            return Ok(IndexWritePlan::SkipAll);
        }
        // Same version with richer current_json (e.g., upgrading Projection -> Principal):
        // update only the prefix row when the existing tail leaf matches.
        if let Some(last_entry) = input.entries.last()
            && let Ok(leaf) = compute_entry_leaf(VerifiedHistoryEntryRef::from_verified(last_entry))
            && hex_lower(&leaf) == parsed.last_leaf_hash
        {
            return Ok(IndexWritePlan::UpdatePrefixMetadataOnly {
                root_hex: parsed.root_hash,
                progress: prev.progress.clone(),
            });
        }
        return Ok(full_rewrite(true));
    }
    if parsed.version > target_version {
        return Ok(IndexWritePlan::SkipAll);
    }
    let prev_idx = usize::try_from(parsed.version)
        .map_err(|_| SyncError::protocol("previous prefix version exceeds usize"))?;
    if let Some(prev_last_entry) = input.entries.get(prev_idx - 1)
        && let Ok(leaf) =
            compute_entry_leaf(VerifiedHistoryEntryRef::from_verified(prev_last_entry))
        && hex_lower(&leaf) == parsed.last_leaf_hash
    {
        return Ok(IndexWritePlan::Append {
            index: HistoryIndex::of(parsed.frontier),
            start_idx: prev_idx,
            replaces_rejected: false,
        });
    }
    Ok(full_rewrite(true))
}

fn compute_entry_leaf(entry: VerifiedHistoryEntryRef<'_>) -> Result<[u8; 32], SyncError> {
    let state = entry.state()?;
    let state_art = artifact_from_json(state)?;
    Ok(read_artifact(
        Some(&state_art),
        "state",
        history_index_leaf,
    )??)
}

/// Persists a verified [`tearleads_client::repos::principal_policy::PrincipalPolicyBundle`]
/// into `principal_history_entries`, `principal_history_nodes`, format-v2
/// `principal_history_prefixes`, and `organization_policy_directories`.
pub(crate) fn persist_policy_bundle_history_index<S: StoragePort + ?Sized>(
    tx: &mut S,
    organization_id: &str,
    bundle: &tearleads_client::repos::principal_policy::PrincipalPolicyBundle,
    force_full_rewrite: bool,
) -> Result<(), SyncError> {
    let parse = |raw: &str| serde_json::from_str::<Value>(raw).ok();
    let (Some(cur_st), Some(cur_pay), Some(cur_proj), Some(cur_gr), Some(cur_env)) = (
        parse(&bundle.current_state_json),
        parse(&bundle.current_payload_json),
        parse(&bundle.current_projection_json),
        parse(&bundle.current_grants_json),
        parse(&bundle.current_member_envelopes_json),
    ) else {
        return Ok(());
    };
    let mut entries =
        serde_json::from_str::<Vec<Value>>(&bundle.previous_states_json).unwrap_or_default();
    entries.push(crate::json_obj! {
        "state": &cur_st,
        "projection": &cur_proj,
        "grants": &cur_gr,
    });
    let current_bundle = crate::json_obj! {
        "currentState": &cur_st,
        "currentProjection": &cur_proj,
        "currentGrants": &cur_gr,
        "currentPayload": &cur_pay,
        "currentMemberEnvelopes": &cur_env,
    };
    let payload_ciphertext = cur_pay.get("ciphertext").and_then(Value::as_str);
    persist_verified_policy_history_index(
        tx,
        &PersistPolicyHistoryIndexInput {
            organization_id,
            principal_type: &bundle.principal_type,
            principal_id: &bundle.principal_id,
            entries: &entries,
            current_bundle: Some(&current_bundle),
            current_payload_ciphertext: payload_ciphertext,
            force_full_rewrite,
        },
    )
}

/// Inputs for [`write_resumed_or_full_history_index_rows`].
pub(super) struct HistoryIndexRowsWrite<'a> {
    pub(super) scope_id: &'a str,
    pub(super) organization_id: &'a str,
    pub(super) entries: &'a [(String, Value)],
    pub(super) delta_entry_rows: &'a [PrincipalHistoryEntry],
    pub(super) delta_node_rows: &'a [PrincipalHistoryProofNode],
    pub(super) persisted_leaf_count: usize,
    pub(super) replaces_rejected_prefix: bool,
}

/// Writes `principal_history_entries` and `principal_history_nodes` inside the
/// active savepoint. For resumed walks, verifies that the stored prefix still
/// covers `persisted_leaf_count` (guarding against an in-flight policy cache
/// clear); if the prefix is missing or changed, rewrites all entries and nodes.
/// Returns the effective `replaces_rejected_prefix` flag for saving the prefix.
pub(super) fn write_resumed_or_full_history_index_rows<S: StoragePort + ?Sized>(
    tx: &mut S,
    write: &HistoryIndexRowsWrite<'_>,
) -> Result<bool, RepoError> {
    let base_intact = if write.persisted_leaf_count > 0 && !write.replaces_rejected_prefix {
        prefix_covers_resumed_base(tx, write)?
    } else {
        true
    };
    if base_intact {
        write_principal_history_entries(tx, write.delta_entry_rows)?;
        write_principal_history_nodes(
            tx,
            write.scope_id,
            write.organization_id,
            write.delta_node_rows,
            &[],
        )?;
        return Ok(write.replaces_rejected_prefix);
    }
    let mut full_entries = Vec::with_capacity(write.entries.len());
    let mut full_index = HistoryIndex::default();
    for (leaf_hash, entry) in write.entries {
        if let Some(digest) = digest_from_hex(leaf_hash) {
            full_index.append(digest);
        }
        full_entries.push(PrincipalHistoryEntry {
            scope_id: write.scope_id.to_owned(),
            organization_id: write.organization_id.to_owned(),
            leaf_hash: leaf_hash.clone(),
            identity_bundle_format: DEFAULT_IDENTITY_BUNDLE_FORMAT,
            entry_json: serde_json::to_string(entry)
                .map_err(|e| RepoError::Conflict(format!("serialize history entry: {e}")))?,
        });
    }
    let _ = full_index.root();
    let full_nodes: Vec<PrincipalHistoryProofNode> = full_index
        .nodes()
        .iter()
        .map(|n| PrincipalHistoryProofNode {
            hash: hex_lower(&n.hash),
            left_hash: hex_lower(&n.left),
            right_hash: hex_lower(&n.right),
        })
        .collect();
    write_principal_history_entries(tx, &full_entries)?;
    write_principal_history_nodes(tx, write.scope_id, write.organization_id, &full_nodes, &[])?;
    Ok(true)
}

fn prefix_covers_resumed_base<S: StoragePort + ?Sized>(
    tx: &mut S,
    write: &HistoryIndexRowsWrite<'_>,
) -> Result<bool, RepoError> {
    let Some(existing) = get_principal_history_prefix(tx, write.scope_id)? else {
        return Ok(false);
    };
    let Some(parsed) = (existing.organization_id == write.organization_id)
        .then(|| parse_history_prefix_progress_v2(&existing.progress))
        .flatten()
    else {
        return Ok(false);
    };
    let Ok(expected_ver) = u64::try_from(write.persisted_leaf_count) else {
        return Ok(false);
    };
    if parsed.version < expected_ver {
        return Ok(false);
    }
    Ok(parsed.version != expected_ver
        || write
            .entries
            .get(write.persisted_leaf_count - 1)
            .is_some_and(|(leaf_hash, _)| *leaf_hash == parsed.last_leaf_hash))
}
