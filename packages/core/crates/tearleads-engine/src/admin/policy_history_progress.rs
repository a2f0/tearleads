//! Format-v2 self-checking resumable Merkle frontier progress codec for
//! `principal_history_prefixes.progress`.

use serde_json::Value;
use tearleads_core::transparency::{Digest, digest_from_hex};

use super::policy_types::PrincipalHeadRef;
use crate::sync::{SyncError, hex_lower, is_sha256_hex};

/// Canonical format version for resumable `principal_history_prefixes.progress`.
pub(crate) const HISTORY_PREFIX_PROGRESS_FORMAT_V2: u64 = 2;

const MAX_FRONTIER_LEVELS: usize = 53;

/// Parsed format-v2 self-checking progress envelope stored in
/// `principal_history_prefixes.progress`.
#[derive(Debug, Clone)]
pub(crate) struct HistoryPrefixProgressV2 {
    pub(crate) version: u64,
    pub(crate) state_hash: String,
    pub(crate) root_hash: String,
    pub(crate) last_leaf_hash: String,
    pub(crate) frontier: Vec<Option<Digest>>,
    pub(crate) latest_authority: Option<Value>,
}

/// Encodes a format-v2 self-checking resumable progress envelope for
/// `principal_history_prefixes.progress`.
pub(crate) fn encode_history_prefix_progress_v2(
    head: &PrincipalHeadRef,
    root_hex: &str,
    last_leaf_hex: &str,
    frontier: &[Option<Digest>],
    latest_authority: Option<&Value>,
) -> Result<String, SyncError> {
    let frontier_json: Vec<Value> = frontier
        .iter()
        .map(|slot| match slot {
            Some(digest) => Value::String(hex_lower(digest)),
            None => Value::Null,
        })
        .collect();
    let envelope = crate::json_obj! {
        "format": HISTORY_PREFIX_PROGRESS_FORMAT_V2,
        "version": head.version,
        "stateHash": &head.state_hash,
        "rootHash": root_hex,
        "lastLeafHash": last_leaf_hex,
        "frontier": Value::Array(frontier_json),
        "latestAuthority": latest_authority.cloned().unwrap_or(Value::Null),
    };
    serde_json::to_string(&envelope)
        .map_err(|e| SyncError::Protocol(format!("serialize history prefix progress failed: {e}")))
}

/// Parses and structurally checks a format-v2 progress envelope.
#[must_use]
pub(crate) fn parse_history_prefix_progress_v2(raw: &str) -> Option<HistoryPrefixProgressV2> {
    let parsed: Value = serde_json::from_str(raw).ok()?;
    let obj = parsed.as_object()?;
    if obj.get("format").and_then(Value::as_u64) != Some(HISTORY_PREFIX_PROGRESS_FORMAT_V2) {
        return None;
    }
    let version = obj.get("version").and_then(Value::as_u64)?;
    if version == 0 {
        return None;
    }
    let state_hash = obj.get("stateHash").and_then(Value::as_str)?;
    let root_hash = obj.get("rootHash").and_then(Value::as_str)?;
    let last_leaf_hash = obj.get("lastLeafHash").and_then(Value::as_str)?;
    if !is_sha256_hex(state_hash) || !is_sha256_hex(root_hash) || !is_sha256_hex(last_leaf_hash) {
        return None;
    }
    let frontier_arr = obj.get("frontier").and_then(Value::as_array)?;
    if frontier_arr.is_empty() || frontier_arr.len() > MAX_FRONTIER_LEVELS {
        return None;
    }
    let mut frontier = Vec::with_capacity(frontier_arr.len());
    for slot in frontier_arr {
        if slot.is_null() {
            frontier.push(None);
        } else {
            let hex = slot.as_str()?;
            frontier.push(Some(digest_from_hex(hex)?));
        }
    }
    if !frontier_matches_tree_size(&frontier, version) {
        return None;
    }
    let latest_authority = match obj.get("latestAuthority") {
        None | Some(Value::Null) => None,
        Some(val) if val.is_object() => {
            let _ = PrincipalHeadRef::from_json(val).ok()?;
            Some(val.clone())
        }
        Some(_) => return None,
    };
    Some(HistoryPrefixProgressV2 {
        version,
        state_hash: state_hash.to_owned(),
        root_hash: root_hash.to_owned(),
        last_leaf_hash: last_leaf_hash.to_owned(),
        frontier,
        latest_authority,
    })
}

pub(crate) fn frontier_matches_tree_size(frontier: &[Option<Digest>], tree_size: u64) -> bool {
    if tree_size == 0 || frontier.is_empty() || frontier.len() > MAX_FRONTIER_LEVELS {
        return false;
    }
    if frontier.last().copied().flatten().is_none() {
        return false;
    }
    if (tree_size >> frontier.len()) != 0 {
        return false;
    }
    frontier
        .iter()
        .enumerate()
        .all(|(bit, slot)| slot.is_some() == (((tree_size >> bit) & 1) == 1))
}
