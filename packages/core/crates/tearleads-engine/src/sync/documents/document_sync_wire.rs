//! Strict response and conflict parsers for document sync
//! (`POST /documents/pulls/query`, `POST /documents/{id}/sync`).

use serde_json::Value;
use tearleads_core::canonical::{StringMap, StringSet};

use crate::sync::SyncError;
pub use crate::sync::documents::document_sync_types::{
    DocumentOutgoingUpdateWire, DocumentPeerFrontier, DocumentPullFrontier,
    DocumentPullItemFailure, DocumentSyncConflictKind, DocumentSyncPullPageWire,
    DocumentSyncResponseWire, DocumentSyncUpdateWire, DocumentWriteAuthorizationEvidence,
    MAX_DOCUMENT_PEER_FRONTIERS, MAX_DOCUMENT_PULL_BATCH_ITEMS, MAX_DOCUMENT_SYNC_OUTGOING_UPDATES,
    MAX_DOCUMENT_SYNC_REQUEST_BYTES, MAX_DOCUMENT_SYNC_RESPONSE_PAGE_UPDATES, WriterKeyIdentity,
};
pub use crate::sync::transport::writer_key_map::{WriterKeyMap, WriterKeyMapIter};

#[cfg(test)]
pub(crate) use crate::test_support::DirectContainerAuthFixture;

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
        return Err(SyncError::protocol(
            "document sync response documentId mismatch",
        ));
    }
    let (commit_lsn, commit_lsn_tracked) = parse_commit_lsn(resp)?;
    let accepted = parse_accepted_outgoing_ids(resp)?;
    let accepted_created_at = parse_accepted_outgoing_created_at(resp)?;
    let bundles_raw = parse_historical_bundles(resp, planned_content_key_epoch)?;
    let pull_page = parse_pull_page(
        resp.get("pullPage")
            .ok_or_else(|| SyncError::protocol("document sync response missing pullPage"))?,
    )?;
    if commit_lsn_tracked && pull_page.has_more && commit_lsn.is_none() {
        return Err(SyncError::protocol(
            "tracked document sync response with hasMore requires commitLsn",
        ));
    }
    let updates = parse_response_updates(resp, expected_document_id)?;

    Ok(DocumentSyncResponseWire {
        document_id: doc_id.to_owned(),
        accepted_outgoing_update_ids: accepted,
        accepted_outgoing_update_created_at: accepted_created_at,
        commit_lsn,
        commit_lsn_tracked,
        content_key_bundles: bundles_raw,
        pull_page,
        updates,
    })
}

#[inline(never)]
fn parse_commit_lsn(resp: &Value) -> Result<(Option<String>, bool), SyncError> {
    let commit_lsn = match resp.get("commitLsn") {
        None | Some(Value::Null) => None,
        Some(Value::String(s)) => Some(s.clone()),
        _ => {
            return Err(SyncError::protocol(
                "document sync response commitLsn must be string or null",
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
                    return Err(SyncError::protocol(
                        "0/0 commitLsn must be declared untracked",
                    ));
                }
                if !is_valid_wal_lsn(lsn) {
                    return Err(SyncError::protocol(
                        "tracked commitLsn is not a valid WAL LSN",
                    ));
                }
            }
            true
        }
        "untracked" => {
            if commit_lsn.as_deref() != Some("0/0") {
                return Err(SyncError::protocol(
                    "untracked commitLsnMode must carry 0/0 sentinel",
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
pub(in crate::sync) fn is_valid_wal_lsn(lsn: &str) -> bool {
    let Some((hi, lo)) = lsn.split_once('/') else {
        return false;
    };
    (1..=8).contains(&hi.len())
        && (1..=8).contains(&lo.len())
        && hi.bytes().all(|b| b.is_ascii_hexdigit())
        && lo.bytes().all(|b| b.is_ascii_hexdigit())
}

#[inline(never)]
fn parse_accepted_outgoing_ids(resp: &Value) -> Result<Vec<String>, SyncError> {
    let accepted_raw = resp
        .get("acceptedOutgoingUpdateIds")
        .and_then(Value::as_array)
        .ok_or_else(|| SyncError::protocol("missing acceptedOutgoingUpdateIds"))?;
    if accepted_raw.len() > MAX_DOCUMENT_SYNC_OUTGOING_UPDATES {
        return Err(SyncError::protocol(
            "acceptedOutgoingUpdateIds exceeds limit",
        ));
    }
    let mut accepted = Vec::with_capacity(accepted_raw.len());
    let mut seen_accepted: StringSet = StringSet::new();
    for item in accepted_raw {
        let id = item
            .as_str()
            .filter(|s| !s.is_empty())
            .ok_or_else(|| SyncError::protocol("acceptedOutgoingUpdateIds invalid entry"))?;
        let id_owned = id.to_owned();
        if !seen_accepted.insert(id_owned.clone()) {
            return Err(SyncError::protocol(
                "duplicate ID in acceptedOutgoingUpdateIds",
            ));
        }
        accepted.push(id_owned);
    }
    Ok(accepted)
}

#[inline(never)]
fn parse_accepted_outgoing_created_at(
    resp: &Value,
) -> Result<Option<Box<StringMap<String>>>, SyncError> {
    let Some(raw) = resp.get("acceptedOutgoingUpdateCreatedAt") else {
        return Ok(None);
    };
    if raw.is_null() {
        return Ok(None);
    }
    let obj = raw.as_object().ok_or_else(|| {
        SyncError::protocol("acceptedOutgoingUpdateCreatedAt must be a JSON object")
    })?;
    if obj.len() > MAX_DOCUMENT_SYNC_OUTGOING_UPDATES {
        return Err(SyncError::protocol(
            "acceptedOutgoingUpdateCreatedAt exceeds limit",
        ));
    }
    if obj.is_empty() {
        return Ok(None);
    }
    let mut map = StringMap::new();
    for (id, value) in obj {
        let ts = value.as_str().filter(|s| !s.is_empty()).ok_or_else(|| {
            SyncError::protocol("acceptedOutgoingUpdateCreatedAt invalid timestamp entry")
        })?;
        if id.is_empty() {
            return Err(SyncError::protocol(
                "acceptedOutgoingUpdateCreatedAt empty update ID key",
            ));
        }
        let _ = map.insert(id.clone(), ts.to_owned());
    }
    Ok(Some(Box::new(map)))
}

#[inline(never)]
fn parse_historical_bundles(
    resp: &Value,
    planned_content_key_epoch: u32,
) -> Result<Vec<Value>, SyncError> {
    let bundles_raw = resp
        .get("contentKeyBundles")
        .and_then(Value::as_array)
        .ok_or_else(|| SyncError::protocol("missing contentKeyBundles"))?;
    let mut seen_epochs: Vec<u32> = Vec::with_capacity(bundles_raw.len());
    for b in bundles_raw {
        let ep_u64 = b
            .get("contentKeyEpoch")
            .and_then(Value::as_u64)
            .ok_or_else(|| SyncError::protocol("historical bundle missing contentKeyEpoch"))?;
        let ep = u32::try_from(ep_u64)
            .map_err(|_| SyncError::protocol("historical bundle epoch exceeds u32"))?;
        if ep == 0 || ep >= planned_content_key_epoch || seen_epochs.contains(&ep) {
            return Err(SyncError::Protocol(
                "historical contentKeyBundles must be distinct epochs strictly older than planned epoch"
                    .to_owned(),
            ));
        }
        seen_epochs.push(ep);
    }
    Ok(bundles_raw.clone())
}

#[inline(never)]
fn parse_response_updates(
    resp: &Value,
    expected_document_id: &str,
) -> Result<Vec<DocumentSyncUpdateWire>, SyncError> {
    let updates_raw = resp
        .get("updates")
        .and_then(Value::as_array)
        .ok_or_else(|| SyncError::protocol("missing updates array"))?;
    if updates_raw.len() > MAX_DOCUMENT_SYNC_RESPONSE_PAGE_UPDATES {
        return Err(SyncError::protocol("updates page exceeds limit"));
    }
    let mut seen_ids = StringSet::new();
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

#[inline(never)]
fn parse_pull_page(val: &Value) -> Result<DocumentSyncPullPageWire, SyncError> {
    let has_more = val
        .get("hasMore")
        .and_then(Value::as_bool)
        .ok_or_else(|| SyncError::protocol("pullPage missing hasMore"))?;
    let next_cursor = match val.get("nextCursor") {
        Some(Value::Null) => None,
        Some(Value::String(s)) if !s.is_empty() => Some(s.clone()),
        _ => {
            return Err(SyncError::protocol("pullPage invalid nextCursor"));
        }
    };
    if has_more != next_cursor.is_some() {
        return Err(SyncError::protocol(
            "pullPage nextCursor disagrees with hasMore",
        ));
    }
    let through_update_count = val
        .get("throughUpdateCount")
        .and_then(Value::as_i64)
        .filter(|&c| c >= 0)
        .ok_or_else(|| SyncError::protocol("pullPage invalid throughUpdateCount"))?;
    let through_update_id = match val.get("throughUpdateId") {
        Some(Value::Null) => None,
        Some(Value::String(s)) if !s.is_empty() => Some(s.clone()),
        _ => {
            return Err(SyncError::protocol("pullPage invalid throughUpdateId"));
        }
    };
    if through_update_id.is_none() != (through_update_count == 0) {
        return Err(SyncError::protocol(
            "pullPage throughUpdateCount disagrees with throughUpdateId",
        ));
    }
    let committed_version_vector = val
        .get("committedVersionVector")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .map(str::to_owned);
    let processed_cursor_missing = val
        .get("processedCursorMissing")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    Ok(DocumentSyncPullPageWire {
        committed_version_vector,
        has_more,
        next_cursor,
        processed_cursor_missing,
        through_update_count,
        through_update_id,
    })
}

#[inline(never)]
fn parse_sync_update(
    val: &Value,
    expected_document_id: &str,
) -> Result<DocumentSyncUpdateWire, SyncError> {
    let doc_id = req_str(val, "documentId", "sync update")?;
    if doc_id != expected_document_id {
        return Err(SyncError::protocol(
            "sync update documentId does not match response document",
        ));
    }
    let ep_u64 = val
        .get("accessEpoch")
        .and_then(Value::as_u64)
        .filter(|&e| e >= 1)
        .ok_or_else(|| SyncError::protocol("sync update missing positive accessEpoch"))?;
    let access_epoch = u32::try_from(ep_u64)
        .map_err(|_| SyncError::protocol("sync update accessEpoch exceeds u32"))?;
    let write_header = val
        .get("writeHeader")
        .filter(|v| v.is_object())
        .cloned()
        .ok_or_else(|| SyncError::protocol("sync update missing writeHeader object"))?;
    let authorization_targets = match val.get("authorizationTargets") {
        None | Some(Value::Null) => None,
        Some(Value::Array(arr)) => Some(arr.clone()),
        Some(_) => {
            return Err(SyncError::protocol(
                "sync update authorizationTargets must be array or null",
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
            .ok_or_else(|| SyncError::protocol("sync update missing authorFingerprint"))?
            .to_owned(),
        created_at: req_str(val, "createdAt", "sync update")?.to_owned(),
        dependency_version_vector: val
            .get("dependencyVersionVector")
            .and_then(Value::as_str)
            .ok_or_else(|| SyncError::protocol("sync update missing dependencyVersionVector"))?
            .to_owned(),
        partial_start_version_vector: val
            .get("partialStartVersionVector")
            .and_then(Value::as_str)
            .ok_or_else(|| SyncError::protocol("sync update missing partialStartVersionVector"))?
            .to_owned(),
        partial_end_version_vector: val
            .get("partialEndVersionVector")
            .and_then(Value::as_str)
            .ok_or_else(|| SyncError::protocol("sync update missing partialEndVersionVector"))?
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
        return Err(SyncError::protocol(
            "peerFrontiers exceeds MAX_DOCUMENT_PEER_FRONTIERS",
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
            .ok_or_else(|| SyncError::protocol("peerFrontier missing committedEndCounter"))?;
        let committed_end_counter = i32::try_from(counter_u64)
            .map_err(|_| SyncError::protocol("peerFrontier committedEndCounter exceeds i32"))?;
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
        .ok_or_else(|| SyncError::protocol("pull failure missing status"))?;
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
        #[cfg(feature = "billing")]
        402 => Ok(DocumentPullItemFailure::PaymentRequired {
            organization_id: body
                .and_then(|b| b.get("organizationId"))
                .and_then(Value::as_str)
                .map(str::to_owned),
            error,
        }),
        #[cfg(not(feature = "billing"))]
        402 => Ok(DocumentPullItemFailure::Forbidden { code, error }),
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

pub(in crate::sync) fn serialize_authorization_json(
    document_manifest: &Value,
    document_kek_targets: &Value,
    containers: &[Value],
    chains: &[Vec<usize>],
    authorizing_container_paths: &[usize],
    principal_policies: Option<&Value>,
) -> Value {
    let mut val = crate::json_obj! {
        "authorizingContainerPaths": authorizing_container_paths.iter().map(|&n| Value::from(n)).collect::<Vec<_>>(),
        "chains": chains.iter().map(|c| Value::Array(c.iter().map(|&i| Value::from(i)).collect())).collect::<Vec<_>>(),
        "containers": containers,
        "documentKekTargets": document_kek_targets,
        "documentManifest": document_manifest,
    };
    if let (Some(policies), Some(obj)) = (principal_policies, val.as_object_mut()) {
        let _ = obj.insert("principalPolicies".to_owned(), policies.clone());
    }
    val
}

use crate::sync::proj::projections_bundle_parse::req_non_empty_str as req_str;
