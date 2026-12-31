//! Authenticated `/entries` full-log replay (`0..signedTreeSize`), RFC 6962
//! Merkle root reconstruction, and `tearleads-core` lineage verification.

use std::collections::BTreeSet;

use tearleads_client::ports::{ClockPort, HttpPort};
use tearleads_core::encode_lower_hex;
use tearleads_core::keying::KeyingVerificationCode;
use tearleads_core::transparency::{
    Digest, SignedTransparencyCheckpoint, TransparencyLineageTracker, TransparencyTrustManifest,
    TrustedTransparencyLog, digest_from_hex, rfc6962_merkle_root,
};
use tearleads_engine::sync::http::SyncHttpClient;

use crate::error::CliError;

use super::http::fetch_entries_page;
use super::lineage::{VisibleEntryFailure, verify_visible_entry};

/// Matches server `MAX_TRANSPARENCY_ENTRIES_LIMIT` (`@tearleads/validators/response`).
const ENTRIES_PAGE_LIMIT: u64 = 256;

pub(super) struct EntryAuditOutcome {
    pub(super) entries_audited: u64,
    pub(super) visible_verified: u64,
    pub(super) opaque_count: u64,
    pub(super) merkle_root_verified: bool,
    pub(super) withheld_org_ids: Vec<String>,
}

pub(super) enum EntryAuditError {
    SecurityViolation {
        code: KeyingVerificationCode,
        leaf_index: Option<u64>,
        error: CliError,
    },
    Other(CliError),
}

enum ScanFailure {
    LineageAfterOpaque {
        code: KeyingVerificationCode,
        leaf_index: u64,
        message: String,
    },
    Audit(EntryAuditError),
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
/// `TransparencyLineageTracker` over all visible leaves (retrying once from
/// index 0 if a lineage error follows an opaque leaf, in case caller org
/// visibility or 2FA state changed mid-scan).
pub(super) fn audit_log_entries<H: HttpPort + ?Sized, K: ClockPort + ?Sized>(
    client: &mut SyncHttpClient<'_, H, K>,
    manifest: &TransparencyTrustManifest,
    trusted_log: &TrustedTransparencyLog,
    signed_cp: &SignedTransparencyCheckpoint,
) -> Result<EntryAuditOutcome, EntryAuditError> {
    let target_size = signed_cp.unsigned.tree_size;
    let signed_root = digest_from_hex(&signed_cp.unsigned.log_root).ok_or_else(|| {
        EntryAuditError::Other(CliError::Runtime(
            "signed checkpoint logRoot is invalid hex".to_owned(),
        ))
    })?;

    if target_size == 0 {
        let empty_root = rfc6962_merkle_root(&[]);
        if empty_root != signed_root {
            return Err(EntryAuditError::SecurityViolation {
                code: KeyingVerificationCode::HashMismatch,
                leaf_index: None,
                error: CliError::Runtime(format!(
                    "empty RFC 6962 Merkle root {} does not match signed checkpoint root {} for '{}'",
                    encode_lower_hex(&empty_root),
                    signed_cp.unsigned.log_root,
                    trusted_log.log_id
                )),
            });
        }
        return Ok(EntryAuditOutcome {
            entries_audited: 0,
            visible_verified: 0,
            opaque_count: 0,
            merkle_root_verified: true,
            withheld_org_ids: Vec::new(),
        });
    }

    for attempt in 0..2 {
        match run_full_scan(client, manifest, trusted_log, signed_cp, signed_root) {
            Ok(outcome) => return Ok(outcome),
            Err(ScanFailure::LineageAfterOpaque { .. }) if attempt == 0 => {}
            Err(ScanFailure::LineageAfterOpaque {
                code,
                leaf_index,
                message,
            }) => {
                return Err(EntryAuditError::SecurityViolation {
                    code,
                    leaf_index: Some(leaf_index),
                    error: CliError::Runtime(format!(
                        "{message} (caller org visibility or 2FA state may have changed mid-scan)"
                    )),
                });
            }
            Err(ScanFailure::Audit(err)) => return Err(err),
        }
    }

    unreachable!("full scan loop always returns within two attempts")
}

fn run_full_scan<H: HttpPort + ?Sized, K: ClockPort + ?Sized>(
    client: &mut SyncHttpClient<'_, H, K>,
    manifest: &TransparencyTrustManifest,
    trusted_log: &TrustedTransparencyLog,
    signed_cp: &SignedTransparencyCheckpoint,
    signed_root: Digest,
) -> Result<EntryAuditOutcome, ScanFailure> {
    let target_size = signed_cp.unsigned.tree_size;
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
        return Err(ScanFailure::Audit(EntryAuditError::SecurityViolation {
            code: KeyingVerificationCode::HashMismatch,
            leaf_index: None,
            error: CliError::Runtime(format!(
                "reconstructed RFC 6962 Merkle root {} does not match signed checkpoint root {} for '{}'",
                encode_lower_hex(&computed),
                signed_cp.unsigned.log_root,
                trusted_log.log_id
            )),
        }));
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
) -> Result<(), ScanFailure> {
    let remaining = scan.target_size.saturating_sub(scan.cursor);
    let page = fetch_entries_page(
        client,
        log_id,
        scan.cursor,
        remaining.min(ENTRIES_PAGE_LIMIT),
    )
    .map_err(|err| ScanFailure::Audit(EntryAuditError::Other(err)))?;
    if page.tree_size < scan.target_size {
        return Err(ScanFailure::Audit(EntryAuditError::Other(
            CliError::Runtime(format!(
                "monitor entries treeSize ({}) is behind signed checkpoint ({}) for '{log_id}'",
                page.tree_size, scan.target_size
            )),
        )));
    }
    if page.entries.is_empty() {
        return Err(ScanFailure::Audit(EntryAuditError::Other(
            CliError::Runtime(format!(
                "monitor entries stopped early at index {} before signed treeSize {}",
                scan.cursor, scan.target_size
            )),
        )));
    }
    for org_id in page.two_factor_withheld_org_ids {
        let _ = scan.withheld_orgs.insert(org_id);
    }
    for entry in &page.entries {
        if entry.leaf_index != scan.cursor {
            return Err(ScanFailure::Audit(EntryAuditError::Other(
                CliError::Runtime(format!(
                    "non-contiguous monitor entry index: expected {}, got {}",
                    scan.cursor, entry.leaf_index
                )),
            )));
        }
        if let Some(detail) = entry.detail.as_ref() {
            match verify_visible_entry(manifest, log_id, entry, detail, &mut scan.lineage) {
                Ok(()) => scan.visible_verified = scan.visible_verified.saturating_add(1),
                Err(VisibleEntryFailure::Lineage {
                    code,
                    message,
                    leaf_index,
                }) => {
                    if scan.opaque_count > 0 {
                        return Err(ScanFailure::LineageAfterOpaque {
                            code,
                            leaf_index,
                            message,
                        });
                    }
                    return Err(ScanFailure::Audit(EntryAuditError::SecurityViolation {
                        code,
                        leaf_index: Some(leaf_index),
                        error: CliError::Runtime(message),
                    }));
                }
                Err(VisibleEntryFailure::HashMismatch {
                    message,
                    leaf_index,
                }) => {
                    return Err(ScanFailure::Audit(EntryAuditError::SecurityViolation {
                        code: KeyingVerificationCode::HashMismatch,
                        leaf_index: Some(leaf_index),
                        error: CliError::Runtime(message),
                    }));
                }
                Err(VisibleEntryFailure::Other(err)) => {
                    return Err(ScanFailure::Audit(EntryAuditError::Other(err)));
                }
            }
        } else {
            scan.lineage
                .skip_opaque_leaf(entry.leaf_index)
                .map_err(|err| {
                    ScanFailure::Audit(EntryAuditError::Other(CliError::Runtime(format!(
                        "opaque leaf index error at {} for '{log_id}': {err}",
                        entry.leaf_index
                    ))))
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
        return Err(ScanFailure::Audit(EntryAuditError::Other(
            CliError::Runtime(format!(
                "monitor entries reported hasMore=false at {} before signed treeSize {}",
                scan.cursor, scan.target_size
            )),
        )));
    }
    Ok(())
}
