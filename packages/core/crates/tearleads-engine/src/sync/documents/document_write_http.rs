//! HTTP submission and hash-only acknowledgement validation for `POST /documents`.

use serde_json::{Map, Value};
use tearleads_client::ports::{ClockPort, HttpPort, StoragePort};
use tearleads_client::repos::verdicts::record_committed_seed_progress;

use crate::sync::documents::document_pull::DOCUMENT_VERDICT_JUDGE;
use crate::sync::documents::document_sync_wire::is_valid_wal_lsn;
use crate::sync::proj::projections_bundle_parse::req_non_empty_str as req_str;
use crate::sync::transport::http::SyncHttpClient;
use crate::sync::{SyncError, is_sha256_hex};

/// Validated hash-only acknowledgement returned by `POST /documents`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DocumentCreateAck {
    /// Committed server document ID.
    pub id: String,
    /// Committed bundle digest.
    pub bundle_digest: String,
    /// Committed content-key epoch.
    pub content_key_epoch: u32,
    /// Signed creation event hash.
    pub event_hash: String,
    /// Committed link-set manifest hash.
    pub manifest_hash: String,
    /// Committed KEK target hash.
    pub target_hash: String,
    /// Server creation timestamp.
    pub created_at: String,
    /// Optional committed seed update ID (when `initialSync` succeeded).
    pub accepted_seed_update_id: Option<String>,
    /// Optional commit LSN from `initialSync`.
    pub seed_commit_lsn: Option<String>,
}

/// Expected signed-plan fields verified against `POST /documents` response.
#[derive(Debug, Clone, Copy)]
pub struct DocumentCreatePlanExpectation<'a> {
    /// Planned document ID signed in the creation event.
    pub expected_document_id: &'a str,
    /// Planned content-key epoch (`>= 1`).
    pub expected_content_key_epoch: u32,
    /// Planned 64-hex `bundleDigest`.
    pub expected_bundle_digest: &'a str,
    /// Signed creation event hash.
    pub expected_event_hash: &'a str,
    /// Committed link-set manifest hash.
    pub expected_manifest_hash: &'a str,
    /// Committed KEK target hash.
    pub expected_target_hash: &'a str,
    /// Expected seed update ID when `initialSync` was submitted.
    pub expected_seed_update_id: Option<&'a str>,
}

/// Submits `POST /documents`, validates the hash-only acknowledgement against
/// expected plan hashes and IDs, validates `initialSync` seed acceptance and
/// commit LSN format, and records committed seed progress when `initialSync`
/// accepted the seed update.
///
/// # Errors
/// Returns [`SyncError`] on HTTP error, hash/ID mismatch, invalid LSN, or
/// storage error.
pub fn create_document_on_server<S, H, K>(
    storage: &mut S,
    client: &mut SyncHttpClient<'_, H, K>,
    request_body: &Value,
    expected: &DocumentCreatePlanExpectation<'_>,
    local_scope: Option<(&str, &str, &str)>,
) -> Result<DocumentCreateAck, SyncError>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
{
    let resp = client.post_json_verified(storage, "/documents", Some(request_body), true)?;
    let id = req_str(&resp, "id", "document create ack")?.to_owned();
    let bundle_digest = req_str(&resp, "bundleDigest", "document create ack")?.to_owned();
    let event_hash = req_str(&resp, "eventHash", "document create ack")?.to_owned();
    let manifest_hash = req_str(&resp, "manifestHash", "document create ack")?.to_owned();
    let target_hash = req_str(&resp, "targetHash", "document create ack")?.to_owned();
    let created_at = req_str(&resp, "createdAt", "document create ack")?.to_owned();
    let ep_u64 = resp
        .get("contentKeyEpoch")
        .and_then(Value::as_u64)
        .filter(|&e| e >= 1)
        .ok_or_else(|| SyncError::protocol("document create ack missing contentKeyEpoch"))?;
    let content_key_epoch =
        u32::try_from(ep_u64).map_err(|_| SyncError::protocol("contentKeyEpoch exceeds u32"))?;

    if id != expected.expected_document_id
        || content_key_epoch != expected.expected_content_key_epoch
        || !is_sha256_hex(&bundle_digest)
        || bundle_digest != expected.expected_bundle_digest
        || event_hash != expected.expected_event_hash
        || manifest_hash != expected.expected_manifest_hash
        || target_hash != expected.expected_target_hash
    {
        return Err(SyncError::crypto(
            "document create acknowledgement disagreed with signed plan",
        ));
    }

    let (accepted_seed_update_id, seed_commit_lsn) =
        if let Some(seed) = resp.get("initialSync").and_then(Value::as_object) {
            validate_initial_sync_ack(storage, seed, &id, expected, local_scope)?
        } else if expected.expected_seed_update_id.is_some() {
            return Err(SyncError::protocol(
                "document create ack missing expected initialSync",
            ));
        } else {
            (None, None)
        };

    Ok(DocumentCreateAck {
        id,
        bundle_digest,
        content_key_epoch,
        event_hash,
        manifest_hash,
        target_hash,
        created_at,
        accepted_seed_update_id,
        seed_commit_lsn,
    })
}

pub(crate) fn verify_initial_sync_ack_json(
    seed: &Map<String, Value>,
    expected: &DocumentCreatePlanExpectation<'_>,
) -> Result<(Option<String>, Option<String>), SyncError> {
    let accepted_arr = seed
        .get("acceptedOutgoingUpdateIds")
        .and_then(Value::as_array)
        .ok_or_else(|| {
            SyncError::protocol(
                "document create initialSync missing acceptedOutgoingUpdateIds array",
            )
        })?;
    let mut accepted_ids = Vec::with_capacity(accepted_arr.len());
    for item in accepted_arr {
        let s = item.as_str().filter(|s| !s.is_empty()).ok_or_else(|| {
            SyncError::Protocol(
                "document create initialSync acceptedOutgoingUpdateIds must be non-empty strings"
                    .to_owned(),
            )
        })?;
        accepted_ids.push(s.to_owned());
    }
    let accepted_id = if let Some(want) = expected.expected_seed_update_id {
        if accepted_ids.as_slice() != [want] {
            return Err(SyncError::Protocol(
                "document create initialSync did not acknowledge exact sent seed update ID"
                    .to_owned(),
            ));
        }
        Some(want.to_owned())
    } else {
        if !accepted_ids.is_empty() {
            return Err(SyncError::protocol(
                "document create initialSync acknowledged unexpected seed update IDs",
            ));
        }
        None
    };
    let lsn = match seed.get("commitLsn") {
        None | Some(Value::Null) => None,
        Some(Value::String(s)) if is_valid_wal_lsn(s) => Some(s.clone()),
        Some(_) => {
            return Err(SyncError::protocol(
                "document create initialSync commitLsn is not a valid WAL LSN",
            ));
        }
    };
    Ok((accepted_id, lsn))
}

fn validate_initial_sync_ack<S: StoragePort + ?Sized>(
    storage: &mut S,
    seed: &Map<String, Value>,
    document_id: &str,
    expected: &DocumentCreatePlanExpectation<'_>,
    local_scope: Option<(&str, &str, &str)>,
) -> Result<(Option<String>, Option<String>), SyncError> {
    let (accepted_id, lsn) = verify_initial_sync_ack_json(seed, expected)?;
    if let (Some(seed_uid), Some((app_kind, local_id, frontier_vv))) =
        (accepted_id.as_deref(), local_scope)
    {
        record_committed_seed_progress(
            storage,
            app_kind,
            local_id,
            document_id,
            seed_uid,
            frontier_vv,
            DOCUMENT_VERDICT_JUDGE,
        )?;
    }
    Ok((accepted_id, lsn))
}
