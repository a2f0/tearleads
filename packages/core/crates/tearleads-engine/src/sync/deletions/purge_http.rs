//! HTTP transport helpers for fetching and submitting verified document purge
//! proofs (`GET/POST /documents/{documentId}/purge`).

use serde_json::Value;
use tearleads_client::ports::{ClockPort, HttpPort, StoragePort};

use crate::sync::transport::http::SyncHttpClient;
use crate::sync::{SyncError, is_sha256_hex, validate_path_segment};

/// Fetches a document purge proof via
/// `GET /documents/{documentId}/purge?documentCheckpointManifestHash=...`.
///
/// # Errors
/// Returns [`SyncError`] on invalid path ID/hash, HTTP failure, or malformed JSON.
pub fn fetch_document_purge_proof<
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
>(
    storage: &mut S,
    client: &mut SyncHttpClient<'_, H, K>,
    document_id: &str,
    checkpoint_manifest_hash: Option<&str>,
) -> Result<Value, SyncError> {
    validate_path_segment(document_id, "documentId")?;
    let path = match checkpoint_manifest_hash {
        Some(hash) => {
            if !is_sha256_hex(hash) {
                return Err(SyncError::protocol(
                    "documentCheckpointManifestHash must be 64-char lowercase hex",
                ));
            }
            format!("/documents/{document_id}/purge?documentCheckpointManifestHash={hash}")
        }
        None => format!("/documents/{document_id}/purge"),
    };
    client.get_json_verified(storage, &path, true)
}

/// Submits a signed `document.purge` mutation via `POST /documents/{documentId}/purge`.
///
/// # Errors
/// Returns [`SyncError`] on invalid path ID or HTTP error.
pub fn submit_document_purge<
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
>(
    storage: &mut S,
    client: &mut SyncHttpClient<'_, H, K>,
    document_id: &str,
    request_body: &Value,
) -> Result<Value, SyncError> {
    validate_path_segment(document_id, "documentId")?;
    let path = format!("/documents/{document_id}/purge");
    client.post_json_verified(storage, &path, Some(request_body), true)
}
