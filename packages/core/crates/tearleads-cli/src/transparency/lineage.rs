//! Canonical leaf frame, hash, routing, and full `tearleads-core` lineage
//! verification for `tearleads transparency audit`.

use tearleads_core::encode_lower_hex;
use tearleads_core::transparency::{
    TransparencyLeafKind, TransparencyLineageTracker, TransparencyTrustManifest,
    parse_transparency_leaf_frame,
};

use crate::error::CliError;

use super::http::{MonitorEntry, VisibleMonitorEntry};

pub(super) fn verify_visible_entry(
    manifest: &TransparencyTrustManifest,
    log_id: &str,
    entry: &MonitorEntry,
    detail: &VisibleMonitorEntry,
    lineage: &mut TransparencyLineageTracker,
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
    lineage.apply_leaf(entry.leaf_index, &leaf).map_err(|err| {
        CliError::Runtime(format!(
            "lineage violation at index {} for '{log_id}': {err}",
            entry.leaf_index
        ))
    })
}
