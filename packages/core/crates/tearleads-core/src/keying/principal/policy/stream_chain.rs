//! Bounded streaming steps for principal-policy chain transitions
//! (`projection_diff`, `grants_diff`) and detached signer key sets
//! (`signer_keys`).

use core::cmp::Ordering;

use super::super::collection::{RunError, normalize_run, out_of_order};
use super::super::items::{Normalized, PrincipalCollectionKind};
use super::signers::{validate_signer_record, verify_signer_keys};
use super::stream::{bad_step, format_handle_json, read_bool, step_stream_bytes};
use super::stream_store::{
    CarryState, DetachedDiff, DetachedSignerKeys, DetachedSummary, insert_carry, insert_summary,
    parse_handle_id, take_carry,
};
use crate::CoreError;
use crate::canonical::compare_canonical_strings;
use crate::keying::base64::decode_canonical_base64;
use crate::keying::{JsRecord, JsValue, KeyingResult, KeyingVerificationCode, refuse};

const MAX_DETACHED_SIGNER_KEYS: usize = 2048;

struct TakenDiffCarry {
    prev_hash: Option<Vec<u8>>,
    curr_hash: Option<Vec<u8>>,
    after: Option<String>,
    shrunk_or_dropped: bool,
    identity_changed: bool,
}

fn take_diff_carry(is_grants: bool, value: JsValue<'_>) -> Result<TakenDiffCarry, CoreError> {
    if value.is_undefined() || value.is_null() {
        return Ok(TakenDiffCarry {
            prev_hash: None,
            curr_hash: None,
            after: None,
            shrunk_or_dropped: false,
            identity_changed: false,
        });
    }
    let id = parse_handle_id(value).ok_or_else(|| bad_step("invalid diff carry handle"))?;
    match take_carry(id) {
        Some(CarryState::Diff {
            is_grants: mode,
            prev_hash,
            curr_hash,
            last_key,
            shrunk_or_dropped,
            identity_changed,
        }) if mode == is_grants => Ok(TakenDiffCarry {
            prev_hash,
            curr_hash,
            after: Some(last_key),
            shrunk_or_dropped,
            identity_changed,
        }),
        _ => Err(bad_step("unknown or mismatched diff carry handle")),
    }
}

/// Linear two-pointer merge scan over canonically sorted `prev` and `curr`
/// chunks: sets `shrunk_or_dropped` on shrink/drop and `identity_changed` on
/// member identity change.
fn scan_sorted_diff(
    prev: &[Normalized<'_>],
    curr: &[Normalized<'_>],
    shrunk_or_dropped: &mut bool,
    identity_changed: &mut bool,
) {
    let mut j = 0;
    for before in prev {
        while let Some(now) = curr.get(j)
            && compare_canonical_strings(now.key(), before.key()) == Ordering::Less
        {
            j += 1;
        }
        let matched = curr
            .get(j)
            .filter(|now| compare_canonical_strings(now.key(), before.key()) == Ordering::Equal);
        match matched {
            None => *shrunk_or_dropped = true,
            Some(now) => {
                if let (Normalized::Projection(b), Normalized::Projection(n)) = (before, now) {
                    if b.role == "admin" && n.role != "admin" {
                        *shrunk_or_dropped = true;
                    }
                    if b.identity_bundle_fingerprint != n.identity_bundle_fingerprint {
                        *identity_changed = true;
                    }
                }
                j += 1;
            }
        }
    }
}

/// Streams a canonical key-partitioned merge-join diff of two projections
/// (`is_grants = false`) or two grant lists (`is_grants = true`), binding the
/// computed flags to both collections' canonical SHA-256 roots.
pub(super) fn step_diff(
    is_grants: bool,
    record: JsRecord<'_>,
) -> Result<KeyingResult<String>, CoreError> {
    let kind = if is_grants {
        PrincipalCollectionKind::Grants
    } else {
        PrincipalCollectionKind::Projection
    };
    let more = read_bool(record.get("more"))?;
    let mut carry = take_diff_carry(is_grants, record.get("carry"))?;
    let prev_run = match normalize_run(kind, record.get("prev"), carry.after.as_deref(), true) {
        Ok(run) => run,
        Err(RunError::OutOfOrder) => return Err(out_of_order()),
        Err(RunError::Refused(refusal)) => {
            return Ok(Ok(format_handle_json(
                None,
                "summary",
                insert_summary(DetachedSummary::Diff(Err(refusal))),
            )?));
        }
    };
    let curr_run = match normalize_run(kind, record.get("curr"), carry.after.as_deref(), true) {
        Ok(run) => run,
        Err(RunError::OutOfOrder) => return Err(out_of_order()),
        Err(RunError::Refused(refusal)) => {
            return Ok(Ok(format_handle_json(
                None,
                "summary",
                insert_summary(DetachedSummary::Diff(Err(refusal))),
            )?));
        }
    };
    scan_sorted_diff(
        &prev_run.items,
        &curr_run.items,
        &mut carry.shrunk_or_dropped,
        &mut carry.identity_changed,
    );
    let (next_prev, final_prev) =
        step_stream_bytes(carry.prev_hash.as_deref(), &prev_run.items, more)?;
    let (next_curr, final_curr) =
        step_stream_bytes(carry.curr_hash.as_deref(), &curr_run.items, more)?;
    if more {
        let next_key = match (
            prev_run.items.last().map(Normalized::key),
            curr_run.items.last().map(Normalized::key),
        ) {
            (Some(a), Some(b)) => {
                if compare_canonical_strings(a, b) == Ordering::Less {
                    b
                } else {
                    a
                }
            }
            (Some(a), None) => a,
            (None, Some(b)) => b,
            (None, None) => return Err(bad_step("non-final diff run must not be empty")),
        };
        let id = insert_carry(CarryState::Diff {
            is_grants,
            prev_hash: next_prev,
            curr_hash: next_curr,
            last_key: next_key.to_owned(),
            shrunk_or_dropped: carry.shrunk_or_dropped,
            identity_changed: carry.identity_changed,
        });
        return Ok(Ok(format_handle_json(None, "carry", id)?));
    }
    let summary = DetachedSummary::Diff(Ok(DetachedDiff {
        is_grants,
        prev_root: final_prev.unwrap_or_default(),
        curr_root: final_curr.unwrap_or_default(),
        shrunk_or_dropped: carry.shrunk_or_dropped,
        identity_changed: carry.identity_changed,
    }));
    Ok(Ok(format_handle_json(
        None,
        "summary",
        insert_summary(summary),
    )?))
}

/// Streams a signer public-key list into a core-owned detached handle,
/// preserving exact two-pass validation order (`validate_signer_record` then
/// `verify_signer_keys`).
pub(super) fn step_signer_keys(record: JsRecord<'_>) -> Result<KeyingResult<String>, CoreError> {
    let more = read_bool(record.get("more"))?;
    let carry_val = record.get("carry");
    let mut set = if carry_val.is_undefined() || carry_val.is_null() {
        DetachedSignerKeys::default()
    } else {
        let id = parse_handle_id(carry_val)
            .ok_or_else(|| bad_step("invalid signer keys carry handle"))?;
        match take_carry(id) {
            Some(CarryState::SignerKeys(set)) => set,
            _ => return Err(bad_step("unknown or mismatched signer keys carry handle")),
        }
    };
    let Some(items) = record.get("items").as_array() else {
        return Ok(refuse(
            KeyingVerificationCode::InvalidShape,
            "principal policy signer keys must be an array",
        ));
    };
    if more && items.is_empty() {
        return Err(bad_step("non-final signer keys run must not be empty"));
    }
    for item in items.iter() {
        let bytes = item
            .as_record()
            .and_then(|rec| rec.get("publicKeyBase64").well_formed_str())
            .and_then(decode_canonical_base64)
            .unwrap_or_default();
        let (user_id, fingerprint) = match validate_signer_record(item, &bytes) {
            Ok(pair) => pair,
            Err(refusal) => return Ok(Err(refusal)),
        };
        if set.keys.len() >= MAX_DETACHED_SIGNER_KEYS {
            return Ok(refuse(
                KeyingVerificationCode::InvalidShape,
                "signer key list exceeds detached limit",
            ));
        }
        set.meta.push(user_id.to_owned());
        set.meta.push(fingerprint.to_owned());
        set.keys.push(bytes);
    }
    if more {
        let id = insert_carry(CarryState::SignerKeys(set));
        return Ok(Ok(format_handle_json(None, "carry", id)?));
    }
    if let Err(refusal) = verify_signer_keys(&set) {
        return Ok(Err(refusal));
    }
    let id = insert_summary(DetachedSummary::SignerKeys(set));
    Ok(Ok(format_handle_json(None, "summary", id)?))
}
