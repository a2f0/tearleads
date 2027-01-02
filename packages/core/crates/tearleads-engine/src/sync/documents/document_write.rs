//! `WriteHeader` ML-DSA-87 signing and document creation (`POST /documents`)
//! acknowledgement validation.

use serde_json::{Map, Value};
use tearleads_client::ports::{RngPort, RngRef};
use tearleads_core::hash::sha256_bytes;
use tearleads_core::keying::base64::encode_canonical_base64;
use tearleads_core::keying::document::header::{
    WriteHeader, WriteHeaderInput, verify_write_header,
};
use tearleads_core::keying::{Obligations, read_artifact, read_artifacts};
use tearleads_core::pqc::ml_dsa87_sign;
use zeroize::Zeroizing;

use crate::sync::crawl::cited_paths::{
    build_authorization_json_for_dependencies, read_dependency_hash_strs,
};
use crate::sync::documents::document_pull::document_authorization_key;
use crate::sync::documents::document_pull_settle::VerifiedWriteHeaderMeta;
use crate::sync::documents::document_sync_wire::{
    DocumentSyncUpdateWire, DocumentWriteAuthorizationEvidence,
};
pub(crate) use crate::sync::documents::document_write_http::verify_initial_sync_ack_json;
pub use crate::sync::documents::document_write_http::{
    DocumentCreateAck, DocumentCreatePlanExpectation, create_document_on_server,
};
use crate::sync::keys::crypto_records::{
    CONTENT_RECORD_ENCRYPTION_SUITE, compute_document_content_record_ciphertext_hash,
    compute_document_content_record_metadata_hash,
};
use crate::sync::transport::fields_parse::req_str;
use crate::sync::{
    SyncError, artifact_from_json, artifact_undefined, hex_lower, verify_obligations,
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
    sign_write_header_dyn(&mut RngRef(rng), input, writer_signing_secret_key)
}

#[inline(never)]
fn sign_write_header_dyn(
    rng: &mut dyn RngPort,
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

/// A signed `WriteHeader`, with what it has to agree with.
pub(in crate::sync) struct WriteHeaderCheck<'a> {
    pub(in crate::sync) header: &'a Value,
    pub(in crate::sync) writer_public_key: &'a [u8],
    /// The document or the blob that was written.
    pub(in crate::sync) object_id: &'a str,
    pub(in crate::sync) organization_id: &'a str,
    pub(in crate::sync) access_manifest_hash: &'a str,
    pub(in crate::sync) target_hash: &'a str,
    pub(in crate::sync) historical: bool,
    /// The verified paths to the document: the one that was written, or the one with the blob.
    pub(in crate::sync) paths: Value,
    /// The verified `blobKekTargets`, if a blob was written.
    pub(in crate::sync) blob_targets: Option<Value>,
}

impl WriteHeaderCheck<'_> {
    /// Checks the signature, and that the writer could write the object.
    pub(in crate::sync) fn verify(self) -> Result<(), SyncError> {
        let is_blob = self.blob_targets.is_some();
        let (header, paths) = (
            artifact_from_json(self.header)?,
            artifact_from_json(&self.paths)?,
        );
        let mut evidence = Map::new();
        let (kind, authorization) = match self.blob_targets {
            Some(targets) => ("blob", crate::json_obj! { "blobKekTargets": targets }),
            None => ("document", self.paths),
        };
        evidence.insert(format!("{kind}Authorization"), authorization);
        evidence.extend([
            (
                "expectedAccessManifestHash".to_owned(),
                self.access_manifest_hash.into(),
            ),
            ("expectedTargetHash".to_owned(), self.target_hash.into()),
            ("historical".to_owned(), self.historical.into()),
            (
                "expectedObject".to_owned(),
                crate::json_obj! {
                    "objectKind": kind,
                    "objectId": self.object_id,
                    "organizationId": self.organization_id,
                },
            ),
        ]);
        let evidence = artifact_from_json(&Value::Object(evidence))?;
        let undefined = artifact_undefined();
        let mut obligations = Obligations::new();
        let verified = read_artifacts(
            [
                (Some(&header), "header"),
                (Some(&evidence), "evidence"),
                (
                    Some(&paths),
                    if is_blob {
                        "blobPaths"
                    } else {
                        "documentPaths"
                    },
                ),
                (Some(&undefined), "undef"),
            ],
            |[header, evidence, paths, undefined]| {
                let (none, held) = ((undefined, undefined), (paths, undefined));
                let input = WriteHeaderInput {
                    header,
                    writer_public_key: self.writer_public_key,
                    evidence,
                    paths: if is_blob { [none, held] } else { [held, none] },
                };
                verify_write_header(&input, &mut obligations).map(|_| ())
            },
        )?;
        verify_obligations(&obligations)?;
        Ok(verified?)
    }
}

pub(in crate::sync) fn verify_update_write_header(
    update: &DocumentSyncUpdateWire,
    organization_id: &str,
    writer_public_keys: &crate::sync::WriterKeyMap,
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
    let pk = writer_public_keys
        .signer_key(writer_user_id, writer_device_id, fp)
        .ok_or_else(|| {
            SyncError::Crypto(format!(
                "missing verified writer public key for user {writer_user_id} device {writer_device_id} fingerprint {fp}"
            ))
        })?;
    let manifest_hash = req_str(&update.write_header, "accessManifestHash", "writeHeader")?;
    let target_hash = req_str(&update.write_header, "targetHash", "writeHeader")?;
    let doc_auth = document_authorizations
        .get(&document_authorization_key(manifest_hash, target_hash))
        .ok_or_else(|| {
            SyncError::Crypto(format!(
                "missing verified documentAuthorization for writeHeader ({manifest_hash}, {target_hash})"
            ))
        })?;
    let header_deps = read_dependency_hash_strs(&update.write_header);
    let doc_auth_json = build_authorization_json_for_dependencies(doc_auth, &header_deps, None)?;
    WriteHeaderCheck {
        header: &update.write_header,
        writer_public_key: pk,
        object_id: &update.document_id,
        organization_id,
        access_manifest_hash: manifest_hash,
        target_hash,
        historical: doc_auth.historical,
        paths: doc_auth_json,
        blob_targets: None,
    }
    .verify()?;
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
    Ok(tearleads_core::uuid_v4_from_bytes(b))
}
