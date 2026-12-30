//! Authenticated `/entries` full-log replay (`0..signedTreeSize`), RFC 6962
//! Merkle root reconstruction, and `tearleads-core` lineage verification.

use std::collections::BTreeSet;

use tearleads_client::ports::{ClockPort, HttpPort};
use tearleads_core::encode_lower_hex;
use tearleads_core::transparency::{
    Digest, SignedTransparencyCheckpoint, TransparencyLineageTracker, TransparencyTrustManifest,
    TrustedTransparencyLog, digest_from_hex, rfc6962_merkle_root,
};
use tearleads_engine::sync::http::SyncHttpClient;

use crate::error::CliError;

use super::http::fetch_entries_page;
use super::lineage::verify_visible_entry;

/// Matches server `MAX_TRANSPARENCY_ENTRIES_LIMIT` (`@tearleads/validators/response`).
const ENTRIES_PAGE_LIMIT: u64 = 256;

pub(super) struct EntryAuditOutcome {
    pub(super) entries_audited: u64,
    pub(super) visible_verified: u64,
    pub(super) opaque_count: u64,
    pub(super) merkle_root_verified: bool,
    pub(super) withheld_org_ids: Vec<String>,
}

struct EntryScanState {
    cursor: u64,
    target_size: u64,
    all_leaf_hashes: Vec<Digest>,
    visible_verified: u64,
    opaque_count: u64,
    withheld_orgs: BTreeSet<String>,
    lineage: TransparencyLineageTracker,
}

/// Replays every entry in `0..signed_cp.tree_size` from genesis, verifies full
/// RFC 6962 Merkle root equality against `signed_cp.log_root`, and enforces
/// `TransparencyLineageTracker` over all visible leaves (tolerating opaque
/// multi-tenant entries).
pub(super) fn audit_log_entries<H: HttpPort + ?Sized, K: ClockPort + ?Sized>(
    client: &mut SyncHttpClient<'_, H, K>,
    manifest: &TransparencyTrustManifest,
    trusted_log: &TrustedTransparencyLog,
    signed_cp: &SignedTransparencyCheckpoint,
) -> Result<EntryAuditOutcome, CliError> {
    let target_size = signed_cp.unsigned.tree_size;
    let signed_root = digest_from_hex(&signed_cp.unsigned.log_root)
        .ok_or_else(|| CliError::Runtime("signed checkpoint logRoot is invalid hex".to_owned()))?;

    if target_size == 0 {
        let empty_root = rfc6962_merkle_root(&[]);
        if empty_root != signed_root {
            return Err(CliError::Runtime(format!(
                "empty RFC 6962 Merkle root {} does not match signed checkpoint root {} for '{}'",
                encode_lower_hex(&empty_root),
                signed_cp.unsigned.log_root,
                trusted_log.log_id
            )));
        }
        return Ok(EntryAuditOutcome {
            entries_audited: 0,
            visible_verified: 0,
            opaque_count: 0,
            merkle_root_verified: true,
            withheld_org_ids: Vec::new(),
        });
    }

    let mut scan = EntryScanState {
        cursor: 0,
        target_size,
        all_leaf_hashes: Vec::new(),
        visible_verified: 0,
        opaque_count: 0,
        withheld_orgs: BTreeSet::new(),
        lineage: TransparencyLineageTracker::new(trusted_log.genesis_anchor.tree_size),
    };

    // Every page strictly advances `scan.cursor` (empty pages fail closed), so
    // the loop terminates in at most `target_size` pages with no artificial cap.
    while scan.cursor < target_size {
        scan_one_entries_page(client, manifest, &trusted_log.log_id, &mut scan)?;
    }

    let computed = rfc6962_merkle_root(&scan.all_leaf_hashes);
    if computed != signed_root {
        return Err(CliError::Runtime(format!(
            "reconstructed RFC 6962 Merkle root {} does not match signed checkpoint root {} for '{}'",
            encode_lower_hex(&computed),
            signed_cp.unsigned.log_root,
            trusted_log.log_id
        )));
    }

    Ok(EntryAuditOutcome {
        entries_audited: target_size,
        visible_verified: scan.visible_verified,
        opaque_count: scan.opaque_count,
        merkle_root_verified: true,
        withheld_org_ids: scan.withheld_orgs.into_iter().collect(),
    })
}

fn scan_one_entries_page<H: HttpPort + ?Sized, K: ClockPort + ?Sized>(
    client: &mut SyncHttpClient<'_, H, K>,
    manifest: &TransparencyTrustManifest,
    log_id: &str,
    scan: &mut EntryScanState,
) -> Result<(), CliError> {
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
            scan.lineage
                .skip_opaque_leaf(entry.leaf_index)
                .map_err(|err| {
                    CliError::Runtime(format!(
                        "opaque leaf index error at {} for '{log_id}': {err}",
                        entry.leaf_index
                    ))
                })?;
            scan.opaque_count = scan.opaque_count.saturating_add(1);
        }
        scan.all_leaf_hashes.push(entry.leaf_hash);
        scan.cursor = scan.cursor.saturating_add(1);
        if scan.cursor >= scan.target_size {
            return Ok(());
        }
    }
    if !page.has_more && page.next_start_index.is_none() {
        return Err(CliError::Runtime(format!(
            "monitor entries reported hasMore=false at {} before signed treeSize {}",
            scan.cursor, scan.target_size
        )));
    }
    Ok(())
}
