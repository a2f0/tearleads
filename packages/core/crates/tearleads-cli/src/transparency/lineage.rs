//! Canonical leaf frame, hash, routing, and visible per-`objectKey` lineage
//! verification for `tearleads transparency audit`.

use std::collections::{BTreeMap, BTreeSet};

use tearleads_core::encode_lower_hex;
use tearleads_core::transparency::{
    TransparencyLeaf, TransparencyLeafKind, TransparencyManifestObjectKind,
    TransparencyTrustManifest, parse_transparency_leaf_frame,
};

use crate::error::CliError;

use super::http::{MonitorEntry, VisibleMonitorEntry};

pub(super) fn verify_visible_entry(
    manifest: &TransparencyTrustManifest,
    log_id: &str,
    entry: &MonitorEntry,
    detail: &VisibleMonitorEntry,
    lineage: &mut VisibleLineageChecker,
) -> Result<(), CliError> {
    let framed = format!(
        r#"{{"domain":"tearleads.keying.transparency-leaf","payload":{}}}"#,
        detail.canonical_leaf_json
    );
    let leaf = parse_transparency_leaf_frame(framed.as_bytes()).map_err(|err| {
        CliError::Runtime(format!(
            "visible leaf at index {} failed canonical frame validation: {err}",
            entry.leaf_index
        ))
    })?;
    let computed_hash = leaf
        .leaf_hash()
        .map_err(|err| CliError::Runtime(format!("failed to hash visible leaf: {err}")))?;
    if computed_hash != entry.leaf_hash {
        return Err(CliError::Runtime(format!(
            "visible leaf hash mismatch at index {}: computed {} != entry {}",
            entry.leaf_index,
            encode_lower_hex(&computed_hash),
            entry.leaf_hash_hex
        )));
    }
    let expected_terminal = matches!(
        leaf.kind(),
        TransparencyLeafKind::RootIdentityPop | TransparencyLeafKind::PurgeProof
    );
    if leaf.kind().as_str() != detail.leaf_kind
        || leaf.object_key() != detail.object_key
        || leaf.commitment_hash() != detail.lineage_hash
        || leaf.prev_hash() != detail.prev_hash.as_deref()
        || expected_terminal != detail.is_terminal
    {
        return Err(CliError::Runtime(format!(
            "monitor entry metadata disagrees with canonical leaf payload at index {}",
            entry.leaf_index
        )));
    }
    let _ = manifest
        .verify_leaf_log_binding(log_id, &leaf)
        .map_err(|err| {
            CliError::Runtime(format!(
                "visible leaf at index {} violates manifest log routing: {err}",
                entry.leaf_index
            ))
        })?;
    lineage.record(entry.leaf_index, &leaf)
}

struct VisibleObjectTip {
    commitment_hash: String,
    terminal: bool,
    counter: Option<u64>,
}

/// Checks per-`objectKey` `prevHash` continuity, monotonic counters, and
/// terminal `purge_proof` / `root_identity_pop` invariants across visible
/// monitor entries (safe on both single-tenant and multi-tenant logs).
pub(super) struct VisibleLineageChecker {
    genesis_tree_size: u64,
    from_genesis: bool,
    tips: BTreeMap<String, VisibleObjectTip>,
    purged_docs: BTreeSet<(String, String)>,
}

impl VisibleLineageChecker {
    pub(super) const fn new(genesis_tree_size: u64, from_genesis: bool) -> Self {
        Self {
            genesis_tree_size,
            from_genesis,
            tips: BTreeMap::new(),
            purged_docs: BTreeSet::new(),
        }
    }

    fn record(&mut self, leaf_index: u64, leaf: &TransparencyLeaf) -> Result<(), CliError> {
        let key = leaf.object_key();
        if let Some(doc_scope) = visible_document_scope(leaf)
            && self.purged_docs.contains(&doc_scope)
        {
            return Err(CliError::Runtime(format!(
                "lineage violation at index {leaf_index}: leaf targets document already terminated by purge_proof"
            )));
        }

        let in_genesis = leaf_index < self.genesis_tree_size;
        let is_terminal = matches!(
            leaf.kind(),
            TransparencyLeafKind::RootIdentityPop | TransparencyLeafKind::PurgeProof
        );
        let counter = visible_leaf_counter(leaf);

        if let Some(prev) = self.tips.get(&key) {
            if in_genesis {
                return Err(CliError::Runtime(format!(
                    "lineage violation at index {leaf_index}: duplicate genesis objectKey '{key}'"
                )));
            }
            if prev.terminal {
                return Err(CliError::Runtime(format!(
                    "lineage violation at index {leaf_index}: leaf follows terminal leaf for '{key}'"
                )));
            }
            if leaf.prev_hash() != Some(prev.commitment_hash.as_str()) {
                return Err(CliError::Runtime(format!(
                    "lineage violation at index {leaf_index}: prevHash does not chain to prior tip for '{key}'"
                )));
            }
            if let (Some(prev_c), Some(next_c)) = (prev.counter, counter)
                && next_c <= prev_c
            {
                return Err(CliError::Runtime(format!(
                    "lineage violation at index {leaf_index}: non-monotonic counter {next_c} <= {prev_c} for '{key}'"
                )));
            }
        } else if self.from_genesis && !in_genesis && leaf.prev_hash().is_some() {
            return Err(CliError::Runtime(format!(
                "lineage violation at index {leaf_index}: initial post-genesis leaf for '{key}' cites unexpected prevHash"
            )));
        }

        if let TransparencyLeaf::PurgeProof(purge) = leaf
            && purge.object_kind == TransparencyManifestObjectKind::Document
        {
            let _ = self
                .purged_docs
                .insert((purge.organization_id.clone(), purge.object_id.clone()));
        }

        let _ = self.tips.insert(
            key,
            VisibleObjectTip {
                commitment_hash: leaf.commitment_hash().to_owned(),
                terminal: is_terminal,
                counter,
            },
        );
        Ok(())
    }
}

fn visible_leaf_counter(leaf: &TransparencyLeaf) -> Option<u64> {
    match leaf {
        TransparencyLeaf::UserDeviceStateHead(v) => Some(v.device_state_version),
        TransparencyLeaf::PrincipalPolicyHead(v) => Some(v.policy_version),
        TransparencyLeaf::AccessManifestHead(v) => Some(v.epoch),
        TransparencyLeaf::DocumentContentKeyBundle(v) => Some(v.content_key_epoch),
        TransparencyLeaf::DocumentContentHead(v) => Some(v.sequence),
        TransparencyLeaf::RootIdentityPop(_)
        | TransparencyLeaf::AttachmentBindingEvent(_)
        | TransparencyLeaf::PurgeProof(_) => None,
    }
}

fn visible_document_scope(leaf: &TransparencyLeaf) -> Option<(String, String)> {
    match leaf {
        TransparencyLeaf::AccessManifestHead(v)
            if v.object_kind == TransparencyManifestObjectKind::Document =>
        {
            Some((v.organization_id.clone(), v.object_id.clone()))
        }
        TransparencyLeaf::DocumentContentKeyBundle(v) => {
            Some((v.organization_id.clone(), v.document_id.clone()))
        }
        TransparencyLeaf::AttachmentBindingEvent(v) => {
            Some((v.organization_id.clone(), v.document_id.clone()))
        }
        TransparencyLeaf::DocumentContentHead(v) => {
            Some((v.organization_id.clone(), v.document_id.clone()))
        }
        TransparencyLeaf::PurgeProof(v)
            if v.object_kind == TransparencyManifestObjectKind::Document =>
        {
            Some((v.organization_id.clone(), v.object_id.clone()))
        }
        _ => None,
    }
}
