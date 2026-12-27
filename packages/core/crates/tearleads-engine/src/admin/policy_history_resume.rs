//! Format-v2 self-checking resumable Merkle frontier progress for
//! `principal_history_prefixes` and incremental history resume verification.

use serde_json::Value;
use tearleads_client::ports::StoragePort;
use tearleads_client::repos::checkpoints::PrincipalPolicyPin;
use tearleads_client::repos::principal_history::{
    get_principal_history_prefix, read_principal_history_entries,
    read_principal_history_proof_nodes,
};
use tearleads_core::canonical::{StringMap, StringSet};
use tearleads_core::keying::principal::history::HistoryIndex;
use tearleads_core::keying::principal::history_index_leaf;
use tearleads_core::keying::principal::policy::{
    PolicyChainEntryInput, normalize_policy_chain_entry,
};
use tearleads_core::keying::read_artifact;
use tearleads_core::transparency::{Digest, digest_from_hex, node_hash};

use super::policy_history::principal_history_scope_id;
pub(crate) use super::policy_history_progress::{
    encode_history_prefix_progress_v2, parse_history_prefix_progress_v2,
};
use super::policy_history_step_resume::wire_prefix_matches_slice;
use super::policy_history_walk::parse_head_from_state;
use super::policy_types::PrincipalHeadRef;
use crate::sync::{SyncError, artifact_from_json, hex_lower};

/// Upper bound on cached prefix versions eligible for local expansion, so a
/// crafted row cannot cause excessive pre-allocation before node verification.
const MAX_RESUMABLE_HISTORY_VERSIONS: u64 = 100_000;

/// Cryptographically verified local history prefix ready for incremental
/// continuation from `after_version = version`.
#[derive(Debug, Clone)]
pub(crate) struct ResumedVerifiedHistory {
    pub(crate) head: PrincipalHeadRef,
    pub(crate) frontier: Vec<Option<Digest>>,
    pub(crate) latest_authority: Option<Value>,
    pub(crate) leaf_entries: Vec<(String, Value)>,
}

/// Result of attempting to resume a principal history walk from local SQLite.
#[derive(Debug)]
pub(crate) enum ResumeHistoryOutcome {
    /// No row exists in `principal_history_prefixes` for this scope.
    None,
    /// A row exists, is intact, and should not be overwritten as damaged,
    /// but is not applicable to this call's checkpoint/authority/references.
    Ineligible,
    /// A row exists and is obsolete (v1 progress) or damaged; caller must walk
    /// from genesis (`after_version = 0`) and replace it with `replaces_rejected = true`.
    Rejected,
    /// Cryptographically verified prefix ready for incremental continuation or exact hit.
    Valid(Box<ResumedVerifiedHistory>),
}

/// Inputs for [`try_resume_verified_history`].
pub(crate) struct ResumeHistoryRequest<'a> {
    pub(crate) organization_id: &'a str,
    pub(crate) principal_type: &'a str,
    pub(crate) principal_id: &'a str,
    pub(crate) checkpoint: &'a PrincipalPolicyPin,
    pub(crate) external_authority: Option<&'a Value>,
    pub(crate) check_external_authority: bool,
    pub(crate) expected_references: &'a [PrincipalHeadRef],
}

/// Attempts to load and cryptographically verify a resumable format-v2 prefix
/// from `principal_history_prefixes`, `principal_history_nodes`, and
/// `principal_history_entries`.
///
/// Never bricks on corrupt or obsolete rows: any parse failure, hash mismatch,
/// or missing node/entry returns [`ResumeHistoryOutcome::Rejected`].
pub(crate) fn try_resume_verified_history<S: StoragePort + ?Sized>(
    storage: &mut S,
    req: &ResumeHistoryRequest<'_>,
) -> Result<ResumeHistoryOutcome, SyncError> {
    let scope_id = principal_history_scope_id(req.principal_type, req.principal_id);
    let prefix = match get_principal_history_prefix(storage, &scope_id) {
        Ok(Some(prefix)) => prefix,
        Ok(None) => return Ok(ResumeHistoryOutcome::None),
        Err(tearleads_client::repos::RepoError::CorruptRow(_)) => {
            return Ok(ResumeHistoryOutcome::Rejected);
        }
        Err(err) => return Err(err.into()),
    };
    if prefix.organization_id != req.organization_id {
        return Ok(ResumeHistoryOutcome::Rejected);
    }
    let Some(progress) = parse_history_prefix_progress_v2(&prefix.progress) else {
        return Ok(ResumeHistoryOutcome::Rejected);
    };
    if progress.version > MAX_RESUMABLE_HISTORY_VERSIONS
        || u64::try_from(prefix.version).ok() != Some(progress.version)
        || prefix.root_hash.as_deref() != Some(progress.root_hash.as_str())
    {
        return Ok(ResumeHistoryOutcome::Rejected);
    }
    let Some(expected_root) = digest_from_hex(&progress.root_hash) else {
        return Ok(ResumeHistoryOutcome::Rejected);
    };
    let Some(expected_last_leaf) = digest_from_hex(&progress.last_leaf_hash) else {
        return Ok(ResumeHistoryOutcome::Rejected);
    };
    let computed_root = HistoryIndex::of(progress.frontier.clone()).root();
    if computed_root != Some(expected_root) {
        return Ok(ResumeHistoryOutcome::Rejected);
    }
    let Some(stored_head) = serde_json::from_str::<Value>(&prefix.head_json)
        .ok()
        .and_then(|v| PrincipalHeadRef::from_json(&v).ok())
    else {
        return Ok(ResumeHistoryOutcome::Rejected);
    };
    if stored_head.principal_type != req.principal_type
        || stored_head.principal_id != req.principal_id
        || stored_head.version != progress.version
        || stored_head.state_hash != progress.state_hash
    {
        return Ok(ResumeHistoryOutcome::Rejected);
    }

    let leaves = match expand_frontier_to_leaves(
        storage,
        &scope_id,
        &progress.frontier,
        usize::try_from(progress.version).unwrap_or(usize::MAX),
    ) {
        Ok(Some(leaves)) => leaves,
        Ok(None) | Err(SyncError::Repo(tearleads_client::repos::RepoError::CorruptRow(_))) => {
            return Ok(ResumeHistoryOutcome::Rejected);
        }
        Err(err) => return Err(err),
    };
    if leaves.last() != Some(&expected_last_leaf) {
        return Ok(ResumeHistoryOutcome::Rejected);
    }
    let (leaf_entries, last_head, derived_latest_authority) = match load_and_verify_resumed_entries(
        storage,
        &scope_id,
        req.organization_id,
        req.principal_type,
        req.principal_id,
        &leaves,
    ) {
        Ok(Some(loaded)) => loaded,
        Ok(None) | Err(SyncError::Repo(tearleads_client::repos::RepoError::CorruptRow(_))) => {
            return Ok(ResumeHistoryOutcome::Rejected);
        }
        Err(err) => return Err(err),
    };
    if last_head != stored_head || derived_latest_authority != progress.latest_authority {
        return Ok(ResumeHistoryOutcome::Rejected);
    }

    if !checkpoint_allows_resume(req.checkpoint, &stored_head) {
        return Ok(ResumeHistoryOutcome::Ineligible);
    }
    if req.check_external_authority
        && !citations_allowed_by_authority(&leaf_entries, req.external_authority)
    {
        return Ok(ResumeHistoryOutcome::Ineligible);
    }
    if !references_match_prefix(&leaf_entries, req.expected_references) {
        return Ok(ResumeHistoryOutcome::Ineligible);
    }

    Ok(ResumeHistoryOutcome::Valid(Box::new(
        ResumedVerifiedHistory {
            head: stored_head,
            frontier: progress.frontier,
            latest_authority: derived_latest_authority,
            leaf_entries,
        },
    )))
}

fn expand_frontier_to_leaves<S: StoragePort + ?Sized>(
    storage: &mut S,
    scope_id: &str,
    frontier: &[Option<Digest>],
    expected_count: usize,
) -> Result<Option<Vec<Digest>>, SyncError> {
    let mut leaves = Vec::with_capacity(expected_count);
    for (height, slot) in frontier.iter().enumerate().rev() {
        let Some(subtree_root) = slot else {
            continue;
        };
        let mut level = vec![*subtree_root];
        for _ in 0..height {
            let unique_hashes: Vec<String> = level
                .iter()
                .map(|d| hex_lower(d))
                .collect::<StringSet>()
                .into_iter()
                .collect();
            let nodes = read_principal_history_proof_nodes(storage, scope_id, &unique_hashes)?;
            let mut next_level = Vec::with_capacity(level.len().saturating_mul(2));
            for parent in &level {
                let parent_hex = hex_lower(parent);
                let Some(node) = nodes.get(&parent_hex) else {
                    return Ok(None);
                };
                let (Some(left), Some(right)) = (
                    digest_from_hex(&node.left_hash),
                    digest_from_hex(&node.right_hash),
                ) else {
                    return Ok(None);
                };
                if node_hash(&left, &right) != *parent {
                    return Ok(None);
                }
                next_level.push(left);
                next_level.push(right);
            }
            level = next_level;
        }
        leaves.extend(level);
    }
    if leaves.len() != expected_count {
        return Ok(None);
    }
    Ok(Some(leaves))
}

type LoadedResumedEntries = (Vec<(String, Value)>, PrincipalHeadRef, Option<Value>);

fn load_and_verify_resumed_entries<S: StoragePort + ?Sized>(
    storage: &mut S,
    scope_id: &str,
    organization_id: &str,
    principal_type: &str,
    principal_id: &str,
    leaves: &[Digest],
) -> Result<Option<LoadedResumedEntries>, SyncError> {
    let leaf_hexes: Vec<String> = leaves.iter().map(|d| hex_lower(d)).collect();
    let entry_map = read_principal_history_entries(storage, scope_id, &leaf_hexes)?;
    let mut leaf_entries = Vec::with_capacity(leaves.len());
    let mut prev_state_hash: Option<String> = None;
    let mut last_head: Option<PrincipalHeadRef> = None;
    let mut latest_authority: Option<Value> = None;

    for (idx, (leaf_digest, leaf_hex)) in leaves.iter().zip(leaf_hexes).enumerate() {
        let Some(row) = entry_map.get(&leaf_hex) else {
            return Ok(None);
        };
        if row.organization_id != organization_id {
            return Ok(None);
        }
        let Ok(entry) = serde_json::from_str::<Value>(&row.entry_json) else {
            return Ok(None);
        };
        let expected_version = u64::try_from(idx + 1).ok();
        let Some(head) = verify_single_stored_entry(
            &entry,
            leaf_digest,
            principal_type,
            principal_id,
            expected_version,
            prev_state_hash.as_deref(),
        ) else {
            return Ok(None);
        };
        if let Some(ea) = entry
            .pointer("/state/externalAuthority")
            .filter(|v| v.is_object())
        {
            latest_authority = Some(ea.clone());
        }
        prev_state_hash = Some(head.state_hash.clone());
        last_head = Some(head);
        leaf_entries.push((leaf_hex, entry));
    }
    let Some(last_head) = last_head else {
        return Ok(None);
    };
    Ok(Some((leaf_entries, last_head, latest_authority)))
}

fn verify_single_stored_entry(
    entry: &Value,
    expected_leaf: &Digest,
    principal_type: &str,
    principal_id: &str,
    expected_version: Option<u64>,
    expected_prev_state_hash: Option<&str>,
) -> Option<PrincipalHeadRef> {
    let expected_version = expected_version?;
    let entry_art = artifact_from_json(entry).ok()?;
    let verified = read_artifact(Some(&entry_art), "entry", |entry_js| {
        let input = PolicyChainEntryInput::of(entry_js)?;
        let normalized = normalize_policy_chain_entry(input)?;
        let leaf = history_index_leaf(input.state)?;
        let prev_matches = match (normalized.state.prev_state_hash, expected_prev_state_hash) {
            (tearleads_core::keying::principal::PreviousStateHash::None, None) => true,
            (
                tearleads_core::keying::principal::PreviousStateHash::Hash(actual),
                Some(expected),
            ) => actual == expected,
            _ => false,
        };
        let valid = leaf == *expected_leaf
            && normalized.state.principal_type == principal_type
            && normalized.state.principal_id == principal_id
            && crate::sync::f64_to_u64(normalized.state.version).ok() == Some(expected_version)
            && prev_matches;
        Ok::<bool, tearleads_core::keying::KeyingRefusal>(valid)
    })
    .ok()?
    .ok()?;
    if !verified {
        return None;
    }
    let head = parse_head_from_state(entry.get("state")?).ok()?;
    (head.principal_type == principal_type
        && head.principal_id == principal_id
        && head.version == expected_version)
        .then_some(head)
}

pub(crate) fn checkpoint_allows_resume(
    checkpoint: &PrincipalPolicyPin,
    head: &PrincipalHeadRef,
) -> bool {
    match checkpoint {
        PrincipalPolicyPin::OwnerOnly => true,
        PrincipalPolicyPin::Pinned {
            version,
            state_hash,
            ..
        } => {
            let Ok(cp_ver) = u64::try_from(*version) else {
                return false;
            };
            if head.version > cp_ver {
                return false;
            }
            if head.version == cp_ver {
                return head.state_hash == *state_hash;
            }
            true
        }
    }
}

pub(crate) fn citations_allowed_by_authority(
    leaf_entries: &[(String, Value)],
    external_authority: Option<&Value>,
) -> bool {
    let Some(ext) = external_authority else {
        return leaf_entries.iter().all(|(_, entry)| {
            entry
                .pointer("/state/externalAuthority")
                .is_none_or(Value::is_null)
        });
    };
    let expected_auth_id = ext
        .pointer("/currentHead/principalId")
        .and_then(Value::as_str);
    let mut allowed: StringMap<String> = StringMap::new();
    if let Some(states) = ext.get("states").and_then(Value::as_array) {
        for item in states {
            if let (Some(ver), Some(hash)) = (
                item.pointer("/head/version").and_then(Value::as_u64),
                item.pointer("/head/stateHash").and_then(Value::as_str),
            ) {
                let _ = allowed.insert(format!("{ver}:{hash}"), hash.to_owned());
            }
        }
    }
    for (_, entry) in leaf_entries {
        let Some(ea) = entry
            .pointer("/state/externalAuthority")
            .filter(|v| !v.is_null())
        else {
            continue;
        };
        let (Some(pid), Some(ver), Some(hash)) = (
            ea.get("principalId").and_then(Value::as_str),
            ea.get("version").and_then(Value::as_u64),
            ea.get("stateHash").and_then(Value::as_str),
        ) else {
            return false;
        };
        if expected_auth_id.is_some_and(|expected| pid != expected) {
            return false;
        }
        if !allowed.contains_key(&format!("{ver}:{hash}")) {
            return false;
        }
    }
    true
}

fn references_match_prefix(
    leaf_entries: &[(String, Value)],
    expected_references: &[PrincipalHeadRef],
) -> bool {
    let prefix_len = u64::try_from(leaf_entries.len()).unwrap_or(u64::MAX);
    for reference in expected_references {
        if reference.version == 0 || reference.version > prefix_len {
            continue;
        }
        let Ok(index) = usize::try_from(reference.version - 1) else {
            return false;
        };
        let Some((_, entry)) = leaf_entries.get(index) else {
            return false;
        };
        let Some(state) = entry.get("state") else {
            return false;
        };
        if parse_head_from_state(state).ok().as_ref() != Some(reference) {
            return false;
        }
    }
    true
}

impl ResumedVerifiedHistory {
    /// Truncates this verified prefix to its first `target_len` entries
    /// (`1..self.leaf_entries.len()`) by recomputing the Merkle frontier over
    /// the already-verified leaf hashes.
    pub(crate) fn truncate_to(mut self, target_len: usize) -> Option<Self> {
        if target_len == 0 || target_len >= self.leaf_entries.len() {
            return None;
        }
        self.leaf_entries.truncate(target_len);
        let mut index = HistoryIndex::default();
        let mut latest_authority = None;
        for (leaf_hex, entry) in &self.leaf_entries {
            index.append(digest_from_hex(leaf_hex)?);
            if let Some(ea) = entry
                .pointer("/state/externalAuthority")
                .filter(|v| v.is_object())
            {
                latest_authority = Some(ea.clone());
            }
        }
        let (_, last_entry) = self.leaf_entries.last()?;
        let head = parse_head_from_state(last_entry.get("state")?).ok()?;
        Some(Self {
            head,
            frontier: index.frontier().to_vec(),
            latest_authority,
            leaf_entries: self.leaf_entries,
        })
    }

    /// Returns the version (`1..=K`) of the entry whose `stateHash` equals
    /// `state_hash`, if present inside this verified prefix.
    #[must_use]
    pub(crate) fn version_of_state_hash(&self, state_hash: &str) -> Option<u64> {
        self.leaf_entries
            .iter()
            .enumerate()
            .find_map(|(i, (_, e))| {
                (e.pointer("/state/stateHash").and_then(Value::as_str) == Some(state_hash))
                    .then(|| u64::try_from(i + 1).ok())
                    .flatten()
            })
    }

    /// Verifies that every entry in `wire_entries[..check_len]` cryptographically
    /// matches this already-verified prefix (matching leaf hash + normalized state/
    /// projection/grant roots, tolerating unsigned `createdAt` differences).
    #[must_use]
    pub(crate) fn wire_prefix_matches(&self, wire_entries: &[Value], check_len: usize) -> bool {
        wire_prefix_matches_slice(&self.leaf_entries, wire_entries, check_len)
    }
}
