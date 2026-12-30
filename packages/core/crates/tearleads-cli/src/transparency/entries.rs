//! Authenticated `/entries` pagination, RFC 6962 full-root reconstruction /
//! incremental inclusion verification, and visible leaf auditing.

use std::collections::BTreeSet;

use tearleads_client::ports::{ClockPort, HttpPort};
use tearleads_client::repos::transparency_pins::TransparencyLogPin;
use tearleads_core::encode_lower_hex;
use tearleads_core::transparency::{
    Checkpoint, Digest, InclusionProof, SignedTransparencyCheckpoint, TransparencyTrustManifest,
    TrustedTransparencyLog, digest_from_hex, rfc6962_merkle_root, rfc6962_verify_inclusion,
};
use tearleads_engine::sync::http::SyncHttpClient;

use crate::error::CliError;

use super::http::{MonitorEntry, fetch_entries_page, fetch_inclusion_proof};
use super::lineage::{VisibleLineageChecker, verify_visible_entry};

const ENTRIES_PAGE_LIMIT: u64 = 64;
const MAX_AUDIT_PAGES: usize = 2048;

pub(super) struct EntryAuditOutcome {
    pub(super) entries_audited: u64,
    pub(super) visible_verified: u64,
    pub(super) opaque_count: u64,
    pub(super) merkle_root_verified: bool,
    pub(super) verified_by_inclusion: bool,
    pub(super) withheld_org_ids: Vec<String>,
}

struct EntryScanState {
    cursor: u64,
    start_index: u64,
    target_size: u64,
    signed_root: Digest,
    all_leaf_hashes: Vec<Digest>,
    visible_verified: u64,
    opaque_count: u64,
    withheld_orgs: BTreeSet<String>,
    lineage: VisibleLineageChecker,
}

pub(super) fn audit_log_entries<H: HttpPort + ?Sized, K: ClockPort + ?Sized>(
    client: &mut SyncHttpClient<'_, H, K>,
    manifest: &TransparencyTrustManifest,
    trusted_log: &TrustedTransparencyLog,
    existing_pin: Option<&TransparencyLogPin>,
    signed_cp: &SignedTransparencyCheckpoint,
) -> Result<EntryAuditOutcome, CliError> {
    let target_size = signed_cp.unsigned.tree_size;
    let start_index = existing_pin.map_or(0, |p| p.latest_seen_checkpoint.unsigned.tree_size);
    let signed_root = digest_from_hex(&signed_cp.unsigned.log_root)
        .ok_or_else(|| CliError::Runtime("signed checkpoint logRoot is invalid hex".to_owned()))?;

    if target_size == 0 || start_index >= target_size {
        return Ok(EntryAuditOutcome {
            entries_audited: 0,
            visible_verified: 0,
            opaque_count: 0,
            merkle_root_verified: target_size == 0 && rfc6962_merkle_root(&[]) == signed_root,
            verified_by_inclusion: false,
            withheld_org_ids: Vec::new(),
        });
    }

    let mut scan = EntryScanState {
        cursor: start_index,
        start_index,
        target_size,
        signed_root,
        all_leaf_hashes: Vec::new(),
        visible_verified: 0,
        opaque_count: 0,
        withheld_orgs: BTreeSet::new(),
        lineage: VisibleLineageChecker::new(trusted_log.genesis_anchor.tree_size, start_index == 0),
    };

    for _page in 0..MAX_AUDIT_PAGES {
        if scan.cursor >= target_size {
            break;
        }
        let done = scan_one_entries_page(client, manifest, &trusted_log.log_id, &mut scan)?;
        if done {
            break;
        }
    }

    if scan.cursor != target_size {
        return Err(CliError::Runtime(format!(
            "monitor entries audit truncated at {}/{target_size} after {MAX_AUDIT_PAGES} pages",
            scan.cursor
        )));
    }

    let merkle_root_verified = if start_index == 0 {
        let computed = rfc6962_merkle_root(&scan.all_leaf_hashes);
        if computed != signed_root {
            return Err(CliError::Runtime(format!(
                "reconstructed RFC 6962 Merkle root {} does not match signed checkpoint root {} for '{}'",
                encode_lower_hex(&computed),
                signed_cp.unsigned.log_root,
                trusted_log.log_id
            )));
        }
        true
    } else {
        false
    };

    Ok(EntryAuditOutcome {
        entries_audited: target_size.saturating_sub(start_index),
        visible_verified: scan.visible_verified,
        opaque_count: scan.opaque_count,
        merkle_root_verified,
        verified_by_inclusion: start_index > 0,
        withheld_org_ids: scan.withheld_orgs.into_iter().collect(),
    })
}

fn scan_one_entries_page<H: HttpPort + ?Sized, K: ClockPort + ?Sized>(
    client: &mut SyncHttpClient<'_, H, K>,
    manifest: &TransparencyTrustManifest,
    log_id: &str,
    scan: &mut EntryScanState,
) -> Result<bool, CliError> {
    let remaining = scan.target_size.saturating_sub(scan.cursor);
    let page = fetch_entries_page(
        client,
        log_id,
        scan.cursor,
        remaining.min(ENTRIES_PAGE_LIMIT),
    )?;
    if page.tree_size < scan.target_size {
        return Err(CliError::Runtime(format!(
            "monitor entries treeSize ({}) is behind signed checkpoint ({}) for '{log_id}'",
            page.tree_size, scan.target_size
        )));
    }
    if page.entries.is_empty() {
        return Err(CliError::Runtime(format!(
            "monitor entries stopped early at index {} before signed treeSize {}",
            scan.cursor, scan.target_size
        )));
    }
    for org_id in page.two_factor_withheld_org_ids {
        let _ = scan.withheld_orgs.insert(org_id);
    }
    for entry in &page.entries {
        if entry.leaf_index != scan.cursor {
            return Err(CliError::Runtime(format!(
                "non-contiguous monitor entry index: expected {}, got {}",
                scan.cursor, entry.leaf_index
            )));
        }
        if let Some(detail) = entry.detail.as_ref() {
            verify_visible_entry(manifest, log_id, entry, detail, &mut scan.lineage)?;
            scan.visible_verified = scan.visible_verified.saturating_add(1);
        } else {
            scan.opaque_count = scan.opaque_count.saturating_add(1);
        }
        if scan.start_index == 0 {
            scan.all_leaf_hashes.push(entry.leaf_hash);
        } else {
            verify_entry_inclusion(client, log_id, scan.target_size, scan.signed_root, entry)?;
        }
        scan.cursor = scan.cursor.saturating_add(1);
    }
    if scan.cursor >= scan.target_size {
        return Ok(true);
    }
    if !page.has_more && page.next_start_index.is_none() {
        return Err(CliError::Runtime(format!(
            "monitor entries reported hasMore=false at {} before signed treeSize {}",
            scan.cursor, scan.target_size
        )));
    }
    Ok(false)
}

fn verify_entry_inclusion<H: HttpPort + ?Sized, K: ClockPort + ?Sized>(
    client: &mut SyncHttpClient<'_, H, K>,
    log_id: &str,
    tree_size: u64,
    signed_root: Digest,
    entry: &MonitorEntry,
) -> Result<(), CliError> {
    let proof = fetch_inclusion_proof(client, log_id, tree_size, entry.leaf_index)?;
    if proof.leaf_hash != entry.leaf_hash {
        return Err(CliError::Runtime(format!(
            "inclusion proof leafHash disagrees with monitor entry at index {} for '{log_id}'",
            entry.leaf_index
        )));
    }
    rfc6962_verify_inclusion(
        &entry.leaf_hash,
        &Checkpoint {
            log_id,
            tree_size,
            root_hash: signed_root,
        },
        &InclusionProof {
            tree_size,
            leaf_index: entry.leaf_index,
            audit_path: &proof.audit_path,
        },
    )
    .map_err(|err| {
        CliError::Runtime(format!(
            "RFC 6962 inclusion proof failed at leafIndex {} for '{log_id}': {err}",
            entry.leaf_index
        ))
    })
}
