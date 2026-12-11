//! Strict response and conflict parsers for document sync
//! (`POST /documents/pulls/query`, `POST /documents/{id}/sync`).

use std::collections::BTreeSet;

use serde_json::Value;

use super::SyncError;
pub use super::document_sync_types::{
    DocumentOutgoingUpdateWire, DocumentPeerFrontier, DocumentPullFrontier,
    DocumentPullItemFailure, DocumentSyncConflictKind, DocumentSyncPullPageWire,
    DocumentSyncResponseWire, DocumentSyncUpdateWire, DocumentWriteAuthorizationEvidence,
    MAX_DOCUMENT_PEER_FRONTIERS, MAX_DOCUMENT_PULL_BATCH_ITEMS, MAX_DOCUMENT_SYNC_OUTGOING_UPDATES,
    MAX_DOCUMENT_SYNC_REQUEST_BYTES, MAX_DOCUMENT_SYNC_RESPONSE_PAGE_UPDATES, WriterKeyIdentity,
};

/// Parses and strictly validates a `DocumentSyncResponse` JSON payload against
/// `expected_document_id` and `planned_content_key_epoch`.
///
/// # Errors
/// Returns [`SyncError::Protocol`] if any response invariant fails (LSN sentinel,
/// pullPage cursor/count mismatch, duplicate update IDs, duplicate or non-older
/// historical content-key bundle epochs).
pub fn parse_document_sync_response(
    resp: &Value,
    expected_document_id: &str,
    planned_content_key_epoch: u32,
) -> Result<DocumentSyncResponseWire, SyncError> {
    let doc_id = req_str(resp, "documentId", "document sync response")?;
    if doc_id != expected_document_id {
        return Err(SyncError::Protocol(
            "document sync response documentId mismatch".to_owned(),
        ));
    }
    let (commit_lsn, commit_lsn_tracked) = parse_commit_lsn(resp)?;
    let accepted = parse_accepted_outgoing_ids(resp)?;
    let bundles_raw = parse_historical_bundles(resp, planned_content_key_epoch)?;
    let pull_page = parse_pull_page(resp.get("pullPage").ok_or_else(|| {
        SyncError::Protocol("document sync response missing pullPage".to_owned())
    })?)?;
    let updates = parse_response_updates(resp, expected_document_id)?;

    Ok(DocumentSyncResponseWire {
        document_id: doc_id.to_owned(),
        accepted_outgoing_update_ids: accepted,
        commit_lsn,
        commit_lsn_tracked,
        content_key_bundles: bundles_raw,
        pull_page,
        updates,
    })
}

fn parse_commit_lsn(resp: &Value) -> Result<(Option<String>, bool), SyncError> {
    let commit_lsn = match resp.get("commitLsn") {
        None | Some(Value::Null) => None,
        Some(Value::String(s)) => Some(s.clone()),
        _ => {
            return Err(SyncError::Protocol(
                "document sync response commitLsn must be string or null".to_owned(),
            ));
        }
    };
    let mode = req_str(resp, "commitLsnMode", "document sync response")?;
    // Per `packages/validators/src/response/authResponse.test.ts`, tracked mode
    // permits `commitLsn: null` (no write LSN) while any non-null value must be
    // a valid non-zero PostgreSQL WAL LSN.
    let tracked = match mode {
        "tracked" => {
            if let Some(ref lsn) = commit_lsn {
                if lsn == "0/0" {
                    return Err(SyncError::Protocol(
                        "0/0 commitLsn must be declared untracked".to_owned(),
                    ));
                }
                if !is_valid_wal_lsn(lsn) {
                    return Err(SyncError::Protocol(
                        "tracked commitLsn is not a valid WAL LSN".to_owned(),
                    ));
                }
            }
            true
        }
        "untracked" => {
            if commit_lsn.as_deref() != Some("0/0") {
                return Err(SyncError::Protocol(
                    "untracked commitLsnMode must carry 0/0 sentinel".to_owned(),
                ));
            }
            false
        }
        other => {
            return Err(SyncError::Protocol(format!(
                "invalid commitLsnMode: {other}"
            )));
        }
    };
    Ok((commit_lsn, tracked))
}

/// Validates PostgreSQL `X/Y` WAL LSN syntax (`1..=8` hex digits on each side).
pub(super) fn is_valid_wal_lsn(lsn: &str) -> bool {
    let Some((hi, lo)) = lsn.split_once('/') else {
        return false;
    };
    (1..=8).contains(&hi.len())
        && (1..=8).contains(&lo.len())
        && hi.bytes().all(|b| b.is_ascii_hexdigit())
        && lo.bytes().all(|b| b.is_ascii_hexdigit())
}

fn parse_accepted_outgoing_ids(resp: &Value) -> Result<Vec<String>, SyncError> {
    let accepted_raw = resp
        .get("acceptedOutgoingUpdateIds")
        .and_then(Value::as_array)
        .ok_or_else(|| SyncError::Protocol("missing acceptedOutgoingUpdateIds".to_owned()))?;
    if accepted_raw.len() > MAX_DOCUMENT_SYNC_OUTGOING_UPDATES {
        return Err(SyncError::Protocol(
            "acceptedOutgoingUpdateIds exceeds limit".to_owned(),
        ));
    }
    let mut accepted = Vec::with_capacity(accepted_raw.len());
    let mut seen_accepted = BTreeSet::new();
    for item in accepted_raw {
        let id = item.as_str().filter(|s| !s.is_empty()).ok_or_else(|| {
            SyncError::Protocol("acceptedOutgoingUpdateIds invalid entry".to_owned())
        })?;
        if !seen_accepted.insert(id) {
            return Err(SyncError::Protocol(
                "duplicate ID in acceptedOutgoingUpdateIds".to_owned(),
            ));
        }
        accepted.push(id.to_owned());
    }
    Ok(accepted)
}

fn parse_historical_bundles(
    resp: &Value,
    planned_content_key_epoch: u32,
) -> Result<Vec<Value>, SyncError> {
    let bundles_raw = resp
        .get("contentKeyBundles")
        .and_then(Value::as_array)
        .ok_or_else(|| SyncError::Protocol("missing contentKeyBundles".to_owned()))?;
    let mut seen_epochs = BTreeSet::new();
    for b in bundles_raw {
        let ep_u64 = b
            .get("contentKeyEpoch")
            .and_then(Value::as_u64)
            .ok_or_else(|| {
                SyncError::Protocol("historical bundle missing contentKeyEpoch".to_owned())
            })?;
        let ep = u32::try_from(ep_u64)
            .map_err(|_| SyncError::Protocol("historical bundle epoch exceeds u32".to_owned()))?;
        if ep == 0 || ep >= planned_content_key_epoch || !seen_epochs.insert(ep) {
            return Err(SyncError::Protocol(
                "historical contentKeyBundles must be distinct epochs strictly older than planned epoch"
                    .to_owned(),
            ));
        }
    }
    Ok(bundles_raw.clone())
}

fn parse_response_updates(
    resp: &Value,
    expected_document_id: &str,
) -> Result<Vec<DocumentSyncUpdateWire>, SyncError> {
    let updates_raw = resp
        .get("updates")
        .and_then(Value::as_array)
        .ok_or_else(|| SyncError::Protocol("missing updates array".to_owned()))?;
    if updates_raw.len() > MAX_DOCUMENT_SYNC_RESPONSE_PAGE_UPDATES {
        return Err(SyncError::Protocol("updates page exceeds limit".to_owned()));
    }
    let mut seen_ids = BTreeSet::new();
    let mut updates = Vec::with_capacity(updates_raw.len());
    for u in updates_raw {
        let parsed = parse_sync_update(u, expected_document_id)?;
        if !seen_ids.insert(parsed.id.clone()) {
            return Err(SyncError::Protocol(format!(
                "duplicate update id in sync response: {}",
                parsed.id
            )));
        }
        updates.push(parsed);
    }
    Ok(updates)
}

fn parse_pull_page(val: &Value) -> Result<DocumentSyncPullPageWire, SyncError> {
    let has_more = val
        .get("hasMore")
        .and_then(Value::as_bool)
        .ok_or_else(|| SyncError::Protocol("pullPage missing hasMore".to_owned()))?;
    let next_cursor = match val.get("nextCursor") {
        Some(Value::Null) => None,
        Some(Value::String(s)) if !s.is_empty() => Some(s.clone()),
        _ => {
            return Err(SyncError::Protocol(
                "pullPage invalid nextCursor".to_owned(),
            ));
        }
    };
    if has_more != next_cursor.is_some() {
        return Err(SyncError::Protocol(
            "pullPage nextCursor disagrees with hasMore".to_owned(),
        ));
    }
    let through_update_count = val
        .get("throughUpdateCount")
        .and_then(Value::as_i64)
        .filter(|&c| c >= 0)
        .ok_or_else(|| SyncError::Protocol("pullPage invalid throughUpdateCount".to_owned()))?;
    let through_update_id = match val.get("throughUpdateId") {
        Some(Value::Null) => None,
        Some(Value::String(s)) if !s.is_empty() => Some(s.clone()),
        _ => {
            return Err(SyncError::Protocol(
                "pullPage invalid throughUpdateId".to_owned(),
            ));
        }
    };
    if through_update_id.is_none() != (through_update_count == 0) {
        return Err(SyncError::Protocol(
            "pullPage throughUpdateCount disagrees with throughUpdateId".to_owned(),
        ));
    }
    Ok(DocumentSyncPullPageWire {
        has_more,
        next_cursor,
        through_update_count,
        through_update_id,
    })
}

fn parse_sync_update(
    val: &Value,
    expected_document_id: &str,
) -> Result<DocumentSyncUpdateWire, SyncError> {
    let doc_id = req_str(val, "documentId", "sync update")?;
    if doc_id != expected_document_id {
        return Err(SyncError::Protocol(
            "sync update documentId does not match response document".to_owned(),
        ));
    }
    let ep_u64 = val
        .get("accessEpoch")
        .and_then(Value::as_u64)
        .filter(|&e| e >= 1)
        .ok_or_else(|| {
            SyncError::Protocol("sync update missing positive accessEpoch".to_owned())
        })?;
    let access_epoch = u32::try_from(ep_u64)
        .map_err(|_| SyncError::Protocol("sync update accessEpoch exceeds u32".to_owned()))?;
    let write_header = val
        .get("writeHeader")
        .filter(|v| v.is_object())
        .cloned()
        .ok_or_else(|| SyncError::Protocol("sync update missing writeHeader object".to_owned()))?;
    let authorization_targets = match val.get("authorizationTargets") {
        None | Some(Value::Null) => None,
        Some(Value::Array(arr)) => Some(arr.clone()),
        Some(_) => {
            return Err(SyncError::Protocol(
                "sync update authorizationTargets must be array or null".to_owned(),
            ));
        }
    };
    Ok(DocumentSyncUpdateWire {
        id: req_str(val, "id", "sync update")?.to_owned(),
        document_id: doc_id.to_owned(),
        access_epoch,
        author_fingerprint: val
            .get("authorFingerprint")
            .and_then(Value::as_str)
            .ok_or_else(|| SyncError::Protocol("sync update missing authorFingerprint".to_owned()))?
            .to_owned(),
        created_at: req_str(val, "createdAt", "sync update")?.to_owned(),
        dependency_version_vector: val
            .get("dependencyVersionVector")
            .and_then(Value::as_str)
            .ok_or_else(|| {
                SyncError::Protocol("sync update missing dependencyVersionVector".to_owned())
            })?
            .to_owned(),
        partial_start_version_vector: val
            .get("partialStartVersionVector")
            .and_then(Value::as_str)
            .ok_or_else(|| {
                SyncError::Protocol("sync update missing partialStartVersionVector".to_owned())
            })?
            .to_owned(),
        partial_end_version_vector: val
            .get("partialEndVersionVector")
            .and_then(Value::as_str)
            .ok_or_else(|| {
                SyncError::Protocol("sync update missing partialEndVersionVector".to_owned())
            })?
            .to_owned(),
        plaintext_hash: req_str(val, "plaintextHash", "sync update")?.to_owned(),
        encrypted_data: req_str(val, "encryptedData", "sync update")?.to_owned(),
        write_header,
        authorization_targets,
    })
}

/// Parses a `409` `DocumentSyncErrorResponse` body into a typed conflict variant.
///
/// # Errors
/// Returns [`SyncError::Protocol`] if the `409` body has an unknown code or invalid frontiers.
pub fn parse_document_sync_conflict(
    code: Option<&str>,
    body: Option<&Value>,
) -> Result<DocumentSyncConflictKind, SyncError> {
    match code {
        Some("document_sync_conflict") => Ok(DocumentSyncConflictKind::Conflict),
        Some("document_sync_update_id_conflict") => Ok(DocumentSyncConflictKind::UpdateIdConflict),
        Some("document_sync_descendant_rekeys_required") => {
            Ok(DocumentSyncConflictKind::DescendantRekeysRequired)
        }
        Some("document_sync_state_stale") => {
            let principal_heads = body
                .and_then(|b| b.get("principalHeads"))
                .and_then(Value::as_array)
                .cloned()
                .unwrap_or_default();
            Ok(DocumentSyncConflictKind::StateStale { principal_heads })
        }
        Some("document_sync_peer_owned") => Ok(DocumentSyncConflictKind::PeerOwned {
            peer_frontiers: parse_peer_frontiers(body)?,
        }),
        Some("document_sync_dependency_uncommitted") => {
            Ok(DocumentSyncConflictKind::DependencyUncommitted {
                peer_frontiers: parse_peer_frontiers(body)?,
            })
        }
        other => Err(SyncError::Protocol(format!(
            "unrecognized 409 document sync conflict code: {other:?}"
        ))),
    }
}

fn parse_peer_frontiers(body: Option<&Value>) -> Result<Vec<DocumentPeerFrontier>, SyncError> {
    let Some(arr) = body
        .and_then(|b| b.get("peerFrontiers"))
        .and_then(Value::as_array)
    else {
        return Ok(Vec::new());
    };
    if arr.len() > MAX_DOCUMENT_PEER_FRONTIERS {
        return Err(SyncError::Protocol(
            "peerFrontiers exceeds MAX_DOCUMENT_PEER_FRONTIERS".to_owned(),
        ));
    }
    let mut out = Vec::with_capacity(arr.len());
    for entry in arr {
        let peer_id = req_str(entry, "peerId", "peerFrontier")?;
        if peer_id.len() > 20 || !peer_id.bytes().all(|b| b.is_ascii_digit()) {
            return Err(SyncError::Protocol(format!(
                "invalid numeric peerId in peerFrontier: {peer_id}"
            )));
        }
        let counter_u64 = entry
            .get("committedEndCounter")
            .and_then(Value::as_u64)
            .ok_or_else(|| {
                SyncError::Protocol("peerFrontier missing committedEndCounter".to_owned())
            })?;
        let committed_end_counter = i32::try_from(counter_u64).map_err(|_| {
            SyncError::Protocol("peerFrontier committedEndCounter exceeds i32".to_owned())
        })?;
        out.push(DocumentPeerFrontier {
            peer_id: peer_id.to_owned(),
            committed_end_counter,
        });
    }
    Ok(out)
}

/// Parses a per-item failure payload from `POST /documents/pulls/query`.
///
/// # Errors
/// Returns [`SyncError::Protocol`] if the failure status is missing or outside
/// `{400, 402, 403, 404, 409}`.
pub fn parse_pull_item_failure(val: &Value) -> Result<DocumentPullItemFailure, SyncError> {
    let status = val
        .get("status")
        .and_then(Value::as_u64)
        .ok_or_else(|| SyncError::Protocol("pull failure missing status".to_owned()))?;
    let body = val.get("body");
    let code = body
        .and_then(|b| b.get("code"))
        .and_then(Value::as_str)
        .map(str::to_owned);
    let error = body
        .and_then(|b| b.get("error").or_else(|| b.get("message")))
        .and_then(Value::as_str)
        .unwrap_or("pull failed")
        .to_owned();
    match status {
        400 => Ok(DocumentPullItemFailure::BadRequest { code, error }),
        402 => Ok(DocumentPullItemFailure::PaymentRequired {
            organization_id: body
                .and_then(|b| b.get("organizationId"))
                .and_then(Value::as_str)
                .map(str::to_owned),
            error,
        }),
        403 => Ok(DocumentPullItemFailure::Forbidden { code, error }),
        404 => Ok(DocumentPullItemFailure::NotFound { code, error }),
        409 => Ok(DocumentPullItemFailure::Conflict(
            parse_document_sync_conflict(code.as_deref(), body)?,
        )),
        _ => Err(SyncError::Protocol(format!(
            "unexpected pull failure status: {status}"
        ))),
    }
}

fn req_str<'a>(val: &'a Value, field: &str, label: &str) -> Result<&'a str, SyncError> {
    val.get(field)
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| SyncError::Protocol(format!("{label} missing {field}")))
}
