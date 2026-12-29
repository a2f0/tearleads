//! `WriteHeader` ML-DSA-87 signing and document creation (`POST /documents`)
//! acknowledgement validation.

use serde_json::Value;
use tearleads_client::ports::{ClockPort, HttpPort, RngPort, StoragePort};
use tearleads_client::repos::verdicts::record_committed_seed_progress;
use tearleads_core::canonical::{ArtifactSigner, parse_artifact_signer};
use tearleads_core::hash::sha256_bytes;
use tearleads_core::keying::base64::encode_canonical_base64;
use tearleads_core::keying::document::header::{
    WriteHeader, WriteHeaderInput, verify_write_header,
};
use tearleads_core::keying::{Obligations, read_artifact, read_artifacts};
use tearleads_core::pqc::ml_dsa87_sign;
use zeroize::Zeroizing;

use super::cited_paths::{build_authorization_json_for_dependencies, read_dependency_hash_strs};
use super::crypto_records::{
    CONTENT_RECORD_ENCRYPTION_SUITE, compute_document_content_record_ciphertext_hash,
    compute_document_content_record_metadata_hash,
};
use super::document_pull::DOCUMENT_VERDICT_JUDGE;
use super::document_sync_wire::{
    DocumentSyncUpdateWire, DocumentWriteAuthorizationEvidence, WriterKeyIdentity, is_valid_wal_lsn,
};
use super::http::SyncHttpClient;
use super::{
    SyncError, artifact_from_json, artifact_undefined, hex_lower, is_sha256_hex, verify_obligations,
};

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
    tearleads_core::canonical::sort_stable(&mut deps);
    deps.dedup();
    let writer_fp = hex_lower(&sha256_bytes(input.writer_public_key));
    let unsigned_json = crate::json_obj! {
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
    };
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
        .ok_or_else(|| SyncError::protocol("unsigned header must be object"))?;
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
    seed: &serde_json::Map<String, Value>,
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
    seed: &serde_json::Map<String, Value>,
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

fn assert_write_header_binds_update_record(
    update: &DocumentSyncUpdateWire,
) -> Result<(), SyncError> {
    let expected_ct_hash = compute_document_content_record_ciphertext_hash(&update.encrypted_data);
    let expected_meta_hash = compute_document_content_record_metadata_hash(
        &update.document_id,
        &update.id,
        &update.partial_start_version_vector,
        &update.partial_end_version_vector,
        &update.dependency_version_vector,
        &update.plaintext_hash,
    )?;
    let header_epoch_valid = update
        .write_header
        .get("contentKeyEpoch")
        .and_then(Value::as_u64)
        .is_some_and(|e| e >= 1 && u32::try_from(e).is_ok());
    if update
        .write_header
        .get("ciphertextHash")
        .and_then(Value::as_str)
        != Some(expected_ct_hash.as_str())
        || update
            .write_header
            .get("metadataHash")
            .and_then(Value::as_str)
            != Some(expected_meta_hash.as_str())
        || update
            .write_header
            .get("contentRecordId")
            .and_then(Value::as_str)
            != Some(update.id.as_str())
        || !header_epoch_valid
    {
        return Err(SyncError::Keying(
            tearleads_core::keying::KeyingRefusal::verification(
                tearleads_core::keying::KeyingVerificationCode::InvalidShape,
                "writeHeader does not bind update record hashes/epoch",
            ),
        ));
    }
    Ok(())
}

/// Verified signer identity and timestamp extracted from an authenticated `WriteHeader`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(super) struct VerifiedWriteHeaderMeta {
    pub(super) writer_user_id: String,
    pub(super) writer_device_id: String,
    pub(super) writer_key_fingerprint: String,
    pub(super) signed_at: String,
}

pub(super) fn verify_update_write_header(
    update: &DocumentSyncUpdateWire,
    organization_id: &str,
    writer_public_keys: &super::WriterKeyMap,
    document_authorizations: &tearleads_core::canonical::StringMap<
        DocumentWriteAuthorizationEvidence,
    >,
) -> Result<VerifiedWriteHeaderMeta, SyncError> {
    assert_write_header_binds_update_record(update)?;
    let writer_user_id = req_str(&update.write_header, "writerUserId", "writeHeader")?;
    let writer_device_id = req_str(&update.write_header, "writerDeviceId", "writeHeader")?;
    let fp = req_str(&update.write_header, "writerKeyFingerprint", "writeHeader")?;
    let signed_at = req_str(&update.write_header, "signedAt", "writeHeader")?;
    if update.author_fingerprint != fp {
        return Err(SyncError::Crypto(
            "server authorFingerprint disagrees with signed writeHeader.writerKeyFingerprint"
                .to_owned(),
        ));
    }
    let key_id = WriterKeyIdentity::new(writer_user_id, writer_device_id, fp);
    let pk = writer_public_keys
        .get(&key_id)
        .or_else(|| match parse_artifact_signer(writer_device_id) {
            ArtifactSigner::Root => {
                writer_public_keys.get(&WriterKeyIdentity::new(writer_user_id, "root", fp))
            }
            ArtifactSigner::Device { .. } => None,
        })
        .ok_or_else(|| {
            SyncError::Crypto(format!(
                "missing verified writer public key for user {writer_user_id} device {writer_device_id} fingerprint {fp}"
            ))
        })?;
    let manifest_hash = req_str(&update.write_header, "accessManifestHash", "writeHeader")?;
    let target_hash = req_str(&update.write_header, "targetHash", "writeHeader")?;
    let doc_auth = document_authorizations
        .get(&format!("{manifest_hash}\0{target_hash}"))
        .ok_or_else(|| {
            SyncError::Crypto(format!(
                "missing verified documentAuthorization for writeHeader ({manifest_hash}, {target_hash})"
            ))
        })?;
    let header_deps = read_dependency_hash_strs(&update.write_header);
    let doc_auth_json = build_authorization_json_for_dependencies(doc_auth, &header_deps, None)?;
    let hdr_art = artifact_from_json(&update.write_header)?;
    let doc_auth_art = artifact_from_json(&doc_auth_json)?;
    let evi_art = artifact_from_json(&crate::json_obj! {
        "expectedAccessManifestHash": manifest_hash,
        "expectedTargetHash": target_hash,
        "expectedObject": crate::json_obj! {
            "objectKind": "document",
            "objectId": &update.document_id,
            "organizationId": organization_id,
        },
        "historical": doc_auth.historical,
        "documentAuthorization": doc_auth_json,
    })?;
    let undef_art = artifact_undefined();
    let mut obligations = Obligations::new();
    let res = read_artifacts(
        [
            (Some(&hdr_art), "header"),
            (Some(&evi_art), "evidence"),
            (Some(&doc_auth_art), "documentPaths"),
            (Some(&undef_art), "undef"),
        ],
        |[hdr_v, evi_v, doc_paths_v, undef]| {
            verify_write_header(
                &WriteHeaderInput {
                    header: hdr_v,
                    writer_public_key: pk,
                    evidence: evi_v,
                    paths: [(doc_paths_v, undef), (undef, undef)],
                },
                &mut obligations,
            )
            .map(|_| ())
        },
    )?;
    verify_obligations(&obligations)?;
    res?;
    Ok(VerifiedWriteHeaderMeta {
        writer_user_id: writer_user_id.to_owned(),
        writer_device_id: writer_device_id.to_owned(),
        writer_key_fingerprint: fp.to_owned(),
        signed_at: signed_at.to_owned(),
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

#[inline(never)]
fn req_str<'a>(val: &'a Value, field: &str, label: &str) -> Result<&'a str, SyncError> {
    val.get(field)
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| SyncError::Protocol(format!("{label} missing {field}")))
}
