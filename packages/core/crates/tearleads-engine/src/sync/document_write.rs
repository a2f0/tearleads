//! `WriteHeader` ML-DSA-87 signing and document creation (`POST /documents`)
//! acknowledgement validation.

use serde_json::{Value, json};
use tearleads_client::ports::{ClockPort, HttpPort, RngPort, StoragePort};
use tearleads_client::repos::verdicts::record_committed_seed_progress;
use tearleads_core::hash::sha256_bytes;
use tearleads_core::keying::base64::encode_canonical_base64;
use tearleads_core::keying::document::header::WriteHeader;
use tearleads_core::keying::read_artifact;
use tearleads_core::pqc::ml_dsa87_sign;
use zeroize::Zeroizing;

use super::crypto_records::CONTENT_RECORD_ENCRYPTION_SUITE;
use super::document_pull::DOCUMENT_VERDICT_JUDGE;
use super::http::SyncHttpClient;
use super::{SyncError, artifact_from_json, hex_lower, is_sha256_hex};

/// Unsigned fields required to sign a document or blob `WriteHeader`.
#[derive(Debug, Clone)]
pub struct WriteHeaderSignInput<'a> {
    /// Owning organization ID.
    pub organization_id: &'a str,
    /// `"document"` or `"blob"`.
    pub object_kind: &'a str,
    /// Server document or blob ID.
    pub object_id: &'a str,
    /// Committed access manifest hash.
    pub access_manifest_hash: &'a str,
    /// Positive content-key epoch.
    pub content_key_epoch: u32,
    /// Committed key target hash.
    pub target_hash: &'a str,
    /// Content record `UUIDv4` (`updateId` or `blobContentRecordId`).
    pub content_record_id: &'a str,
    /// Derived 64-hex `nonceDomainHash`.
    pub nonce_domain_hash: &'a str,
    /// Derived 64-hex `metadataHash`.
    pub metadata_hash: &'a str,
    /// Derived 64-hex `ciphertextHash`.
    pub ciphertext_hash: &'a str,
    /// Container manifest hashes of the authorizing container paths (sorted & deduped).
    pub dependency_manifest_hashes: &'a [String],
    /// Writer user ID.
    pub writer_user_id: &'a str,
    /// Writer device ID.
    pub writer_device_id: &'a str,
    /// Writer ML-DSA-87 public key (`2,592` bytes, used to derive `writerKeyFingerprint`).
    pub writer_public_key: &'a [u8],
    /// ISO-8601 `signedAt` timestamp.
    pub signed_at: &'a str,
}

/// Signed `WriteHeader` JSON + its canonical `computeWriteHeaderHash`.
#[derive(Debug, Clone)]
pub struct SignedWriteHeader {
    /// Complete signed `WriteHeader` wire JSON object.
    pub header_json: Value,
    /// Canonical 64-hex `computeWriteHeaderHash`.
    pub header_hash: String,
}

/// Constructs, normalizes, and ML-DSA-87 signs a `WriteHeader`, verifying that
/// it passes `tearleads_core::keying::document::header::WriteHeader::normalize`.
///
/// # Errors
/// Returns [`SyncError`] if any header field is invalid or signing fails.
pub fn sign_write_header<R: RngPort + ?Sized>(
    rng: &mut R,
    input: &WriteHeaderSignInput<'_>,
    writer_signing_secret_key: &[u8],
) -> Result<SignedWriteHeader, SyncError> {
    let mut deps: Vec<String> = input.dependency_manifest_hashes.to_vec();
    deps.sort();
    deps.dedup();
    let writer_fp = hex_lower(&sha256_bytes(input.writer_public_key));
    let unsigned_json = json!({
        "version": 1,
        "dependencyManifestHashes": deps,
        "organizationId": input.organization_id,
        "objectKind": input.object_kind,
        "objectId": input.object_id,
        "accessManifestHash": input.access_manifest_hash,
        "contentKeyEpoch": input.content_key_epoch,
        "targetHash": input.target_hash,
        "encryptionSuite": CONTENT_RECORD_ENCRYPTION_SUITE,
        "contentRecordId": input.content_record_id,
        "nonceDomainHash": input.nonce_domain_hash,
        "metadataHash": input.metadata_hash,
        "ciphertextHash": input.ciphertext_hash,
        "writerUserId": input.writer_user_id,
        "writerDeviceId": input.writer_device_id,
        "writerKeyFingerprint": writer_fp,
        "signedAt": input.signed_at,
    });
    let unsigned_art = artifact_from_json(&unsigned_json)?;
    let signing_bytes = read_artifact(Some(&unsigned_art), "unsignedWriteHeader", |val| {
        let hdr = WriteHeader::normalize_unsigned(val)?;
        hdr.assert_nonce_domain_hash()?;
        hdr.signing_bytes()
    })??;
    let mut sign_rng = Zeroizing::new([0_u8; 32]);
    rng.fill_bytes(&mut *sign_rng)?;
    let sig_bytes = ml_dsa87_sign(
        &signing_bytes,
        writer_signing_secret_key,
        &*sign_rng,
        &[],
        false,
    )?;
    let sig_b64 = encode_canonical_base64(&sig_bytes);

    let mut signed_obj = unsigned_json
        .as_object()
        .cloned()
        .ok_or_else(|| SyncError::Protocol("unsigned header must be object".to_owned()))?;
    signed_obj.insert("signature".to_owned(), Value::String(sig_b64));
    let header_json = Value::Object(signed_obj);
    let signed_art = artifact_from_json(&header_json)?;
    let header_hash = read_artifact(Some(&signed_art), "signedWriteHeader", |val| {
        let hdr = WriteHeader::normalize(val)?;
        Ok::<_, tearleads_core::keying::KeyingRefusal>(hex_lower(&hdr.hash()?))
    })??;

    Ok(SignedWriteHeader {
        header_json,
        header_hash,
    })
}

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

/// Submits `POST /documents`, validates the hash-only acknowledgement against
/// expected plan hashes, and records committed seed progress when `initialSync`
/// accepted the seed update.
///
/// # Errors
/// Returns [`SyncError`] on HTTP error, hash mismatch, or storage error.
#[allow(clippy::too_many_arguments)]
pub fn create_document_on_server<S, H, K>(
    storage: &mut S,
    client: &mut SyncHttpClient<'_, H, K>,
    request_body: &Value,
    expected_event_hash: &str,
    expected_manifest_hash: &str,
    expected_target_hash: &str,
    local_scope: Option<(&str, &str, &str)>,
) -> Result<DocumentCreateAck, SyncError>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
{
    let resp = client.post_json("/documents", Some(request_body), true)?;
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
        .ok_or_else(|| {
            SyncError::Protocol("document create ack missing contentKeyEpoch".to_owned())
        })?;
    let content_key_epoch = u32::try_from(ep_u64)
        .map_err(|_| SyncError::Protocol("contentKeyEpoch exceeds u32".to_owned()))?;

    if !is_sha256_hex(&bundle_digest)
        || event_hash != expected_event_hash
        || manifest_hash != expected_manifest_hash
        || target_hash != expected_target_hash
    {
        return Err(SyncError::Crypto(
            "document create acknowledgement hashes disagreed with signed plan".to_owned(),
        ));
    }

    let (accepted_seed_update_id, seed_commit_lsn) =
        if let Some(seed) = resp.get("initialSync").and_then(Value::as_object) {
            let accepted_id = seed
                .get("acceptedOutgoingUpdateIds")
                .and_then(Value::as_array)
                .and_then(|a| a.first())
                .and_then(Value::as_str)
                .map(str::to_owned);
            let lsn = seed
                .get("commitLsn")
                .and_then(Value::as_str)
                .map(str::to_owned);
            if let (Some(seed_uid), Some((app_kind, local_id, frontier_vv))) =
                (accepted_id.as_deref(), local_scope)
            {
                record_committed_seed_progress(
                    storage,
                    app_kind,
                    local_id,
                    &id,
                    seed_uid,
                    frontier_vv,
                    DOCUMENT_VERDICT_JUDGE,
                )?;
            }
            (accepted_id, lsn)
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

/// Generates a lowercase RFC 4122 version-4 UUID from `rng`.
///
/// # Errors
/// Returns [`SyncError::Port`] if `rng` fails.
pub fn random_uuid_v4<R: RngPort + ?Sized>(rng: &mut R) -> Result<String, SyncError> {
    let mut b = [0_u8; 16];
    rng.fill_bytes(&mut b)?;
    b[6] = (b[6] & 0x0f) | 0x40;
    b[8] = (b[8] & 0x3f) | 0x80;
    let hex = hex_lower(&b);
    Ok(format!(
        "{}-{}-{}-{}-{}",
        hex.get(0..8).unwrap_or_default(),
        hex.get(8..12).unwrap_or_default(),
        hex.get(12..16).unwrap_or_default(),
        hex.get(16..20).unwrap_or_default(),
        hex.get(20..32).unwrap_or_default(),
    ))
}

fn req_str<'a>(val: &'a Value, field: &str, label: &str) -> Result<&'a str, SyncError> {
    val.get(field)
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| SyncError::Protocol(format!("{label} missing {field}")))
}
