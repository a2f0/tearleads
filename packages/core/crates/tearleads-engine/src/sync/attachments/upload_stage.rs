//! Multipart blob stage persistence, resume verification, and missing-part upload
//! (`multipartUpload.ts` + `multipartStageResolution.ts` + `attachmentUploadResume.ts`).

use std::collections::BTreeMap;

use tearleads_client::ports::{BulkCryptoPort, ClockPort, HttpPort, RngPort, StoragePort};
use tearleads_client::repos::attachments::{
    PendingAttachmentRecord, StagedAttachmentUpload, StagedMultipartUpload,
    upsert_pending_attachment,
};
use tearleads_core::hash::sha256_bytes;
use tearleads_core::keying::base64::{decode_canonical_base64, encode_canonical_base64};
use tearleads_core::keying::document::header::WriteHeader;
use tearleads_core::keying::read_artifact;
use tearleads_core::pqc::ml_dsa87_verify;
use zeroize::Zeroizing;

use crate::blobs::BlobByteSource;

use super::super::containers_types::parse_iso8601_utc_nanos;
use super::super::crypto_blobs::md5_base64;
use super::super::document_write::random_uuid_v4;
use super::super::http::SyncHttpClient;
use super::super::{SyncError, artifact_from_json, hex_lower};
use super::envelope::BlobEncryptionPlan;
use super::wire_http::{
    get_multipart_blob_stage, initiate_multipart_blob_stage, list_document_attachments,
    request_multipart_part_upload_grant, upload_multipart_part_to_signed_url,
};
use super::wire_types::{
    MAX_MULTIPART_FIRST_PARTS, MultipartFirstPartRequest, MultipartPartUploadGrantWire,
    MultipartStageStatusWire, is_multipart_stage_replaceable,
};

const PART_GRANT_EXPIRY_SAFETY_MARGIN_MS: u64 = 30_000;

fn is_part_grant_fresh(grant: &MultipartPartUploadGrantWire, now_ms: u64) -> bool {
    let Some((expires_secs, expires_nanos)) = parse_iso8601_utc_nanos(&grant.expires_at) else {
        return false;
    };
    let min_ms = now_ms.saturating_add(PART_GRANT_EXPIRY_SAFETY_MARGIN_MS);
    let min_secs = i64::try_from(min_ms / 1_000).unwrap_or(i64::MAX);
    let min_nanos = u32::try_from((min_ms % 1_000) * 1_000_000).unwrap_or(0);
    (expires_secs, expires_nanos) > (min_secs, min_nanos)
}

pub(super) enum StageAttempt {
    Staged {
        stage_id: String,
        parts_uploaded: usize,
    },
    AlreadyBound {
        binding_id: String,
    },
    StageUnavailableRecovered,
}

#[allow(clippy::too_many_arguments)]
pub(super) fn stage_multipart_plan<S, H, K, C, R, Src>(
    storage: &mut S,
    client: &mut SyncHttpClient<'_, H, K>,
    crypto: &C,
    rng: &mut R,
    pending: &mut PendingAttachmentRecord,
    document_id: &str,
    signer_public_key: &[u8],
    plan: &BlobEncryptionPlan,
    source: &Src,
) -> Result<StageAttempt, SyncError>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
    C: BulkCryptoPort + ?Sized,
    R: RngPort + ?Sized,
    Src: BlobByteSource + ?Sized,
{
    let mut prepared_first_parts: BTreeMap<u32, (Vec<u8>, String)> = BTreeMap::new();
    let mut last_encrypted_chunk: Option<(u32, Vec<u8>)> = None;
    let resume_stage_id = pending
        .upload
        .as_ref()
        .and_then(|u| u.multipart.as_ref())
        .map(|m| m.stage_id.clone());

    let stage = if let Some(ref sid) = resume_stage_id {
        match get_multipart_blob_stage(
            client,
            sid,
            &plan.organization_id,
            plan.encrypted_byte_length,
            &plan.encrypted_sha256,
        ) {
            Ok(s) => s,
            Err(err) if is_multipart_stage_replaceable(&err) => {
                let bindings = list_document_attachments(client, document_id)?;
                if let Some(active) = bindings
                    .iter()
                    .find(|b| b.slot_id == pending.slot_id && b.blob_id == plan.blob_id)
                {
                    verify_self_authored_adopted_binding(active, plan, signer_public_key)?;
                    return Ok(StageAttempt::AlreadyBound {
                        binding_id: active.binding_id.clone(),
                    });
                }
                pending.upload = Some(create_fresh_upload_identity(rng, &plan.plaintext_sha256)?);
                upsert_pending_attachment(storage, pending)?;
                return Ok(StageAttempt::StageUnavailableRecovered);
            }
            Err(err) => return Err(err),
        }
    } else {
        let first_count = plan.layout.part_count.min(MAX_MULTIPART_FIRST_PARTS);
        let mut first_reqs = Vec::with_capacity(first_count);
        for idx in 0..first_count {
            let part_num = u32::try_from(idx + 1).unwrap_or(1);
            let bytes =
                plan.encrypt_transport_part_cached(crypto, source, idx, &mut last_encrypted_chunk)?;
            let md5 = md5_base64(&bytes);
            first_reqs.push(MultipartFirstPartRequest {
                part_number: part_num,
                byte_length: bytes.len(),
                content_md5: md5.clone(),
            });
            prepared_first_parts.insert(part_num, (bytes, md5));
        }
        initiate_multipart_blob_stage(
            client,
            &plan.organization_id,
            plan.encrypted_byte_length,
            &plan.encrypted_sha256,
            &first_reqs,
        )?
    };
    persist_stage_id(
        storage,
        pending,
        plan.layout.transport_part_size,
        &stage.stage_id,
    )?;
    if stage.completed {
        return Ok(StageAttempt::Staged {
            stage_id: stage.stage_id,
            parts_uploaded: 0,
        });
    }
    let parts_uploaded = upload_missing_parts(
        client,
        crypto,
        plan,
        source,
        &stage,
        &mut prepared_first_parts,
        &mut last_encrypted_chunk,
    )?;
    Ok(StageAttempt::Staged {
        stage_id: stage.stage_id,
        parts_uploaded,
    })
}

fn verify_self_authored_adopted_binding(
    active: &super::wire_types::BlobAttachmentSummaryWire,
    plan: &BlobEncryptionPlan,
    signer_public_key: &[u8],
) -> Result<(), SyncError> {
    let hdr_art = artifact_from_json(&active.write_header)?;
    let expected_fp = hex_lower(&sha256_bytes(signer_public_key));
    let (signing_bytes, sig_b64) = read_artifact(Some(&hdr_art), "writeHeader", |val| {
        let hdr = WriteHeader::normalize(val)?;
        hdr.assert_nonce_domain_hash()?;
        let matches = hdr.object_id.well_formed() == Some(plan.blob_id.as_str())
            && hdr.organization_id.well_formed() == Some(plan.organization_id.as_str())
            && hdr.ciphertext_hash == plan.encrypted_sha256.as_str()
            && hdr.metadata_hash == plan.metadata_hash.as_str()
            && hdr.nonce_domain_hash == plan.nonce_domain_hash.as_str()
            && hdr.writer_key_fingerprint == expected_fp.as_str();
        if !matches {
            return Err(tearleads_core::keying::KeyingRefusal::verification(
                tearleads_core::keying::KeyingVerificationCode::ObjectMismatch,
                "adopted attachment binding writeHeader did not match staged blob plan",
            ));
        }
        let sig = hdr
            .signature
            .and_then(tearleads_core::keying::JsString::well_formed)
            .map(str::to_owned)
            .ok_or_else(|| {
                tearleads_core::keying::KeyingRefusal::verification(
                    tearleads_core::keying::KeyingVerificationCode::SignatureMismatch,
                    "adopted attachment binding writeHeader missing signature",
                )
            })?;
        Ok::<_, tearleads_core::keying::KeyingRefusal>((hdr.signing_bytes()?, sig))
    })??;
    let sig_bytes = decode_canonical_base64(&sig_b64).ok_or_else(|| {
        SyncError::Crypto("adopted attachment writeHeader signature invalid base64".to_owned())
    })?;
    if !ml_dsa87_verify(&sig_bytes, &signing_bytes, signer_public_key, &[]) {
        return Err(SyncError::Crypto(
            "adopted attachment writeHeader ML-DSA-87 signature invalid".to_owned(),
        ));
    }
    Ok(())
}

fn persist_stage_id<S: StoragePort + ?Sized>(
    storage: &mut S,
    pending: &mut PendingAttachmentRecord,
    transport_part_size: usize,
    stage_id: &str,
) -> Result<(), SyncError> {
    if let Some(ref mut upload) = pending.upload {
        let part_size_i64 = i64::try_from(transport_part_size).unwrap_or(i64::MAX);
        if upload.multipart.as_ref().map(|m| m.stage_id.as_str()) != Some(stage_id) {
            upload.multipart = Some(StagedMultipartUpload {
                part_size: part_size_i64,
                stage_id: stage_id.to_owned(),
            });
            upsert_pending_attachment(storage, pending)?;
        }
    }
    Ok(())
}

#[allow(clippy::too_many_arguments)]
fn upload_missing_parts<H, K, C, Src>(
    client: &mut SyncHttpClient<'_, H, K>,
    crypto: &C,
    plan: &BlobEncryptionPlan,
    source: &Src,
    stage: &MultipartStageStatusWire,
    prepared_first_parts: &mut BTreeMap<u32, (Vec<u8>, String)>,
    last_encrypted_chunk: &mut Option<(u32, Vec<u8>)>,
) -> Result<usize, SyncError>
where
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
    C: BulkCryptoPort + ?Sized,
    Src: BlobByteSource + ?Sized,
{
    let uploaded_by_num: BTreeMap<u32, usize> = stage
        .uploaded_parts
        .iter()
        .map(|p| (p.part_number, p.byte_length))
        .collect();
    let mut parts_uploaded = 0_usize;
    for part_idx in 0..plan.layout.part_count {
        let part_num = u32::try_from(part_idx + 1).unwrap_or(1);
        let expected_len = plan.layout.part_byte_length(part_idx)?;
        if uploaded_by_num.get(&part_num) == Some(&expected_len) {
            continue;
        }
        let (part_bytes, md5) = if let Some(pre) = prepared_first_parts.remove(&part_num) {
            pre
        } else {
            let bytes =
                plan.encrypt_transport_part_cached(crypto, source, part_idx, last_encrypted_chunk)?;
            let md5 = md5_base64(&bytes);
            (bytes, md5)
        };
        let grant = if let Some(pre_grant) = stage.initial_part_grants.get(&part_num)
            && is_part_grant_fresh(pre_grant, client.now_ms())
        {
            pre_grant.clone()
        } else {
            request_multipart_part_upload_grant(
                client,
                &stage.stage_id,
                &stage.upload_id,
                part_num,
                part_bytes.len(),
                &md5,
            )?
        };
        let _etag = upload_multipart_part_to_signed_url(client, &grant, part_bytes)?;
        parts_uploaded += 1;
    }
    Ok(parts_uploaded)
}

pub(super) struct ResolvedUploadIdentity {
    pub(super) blob_id: String,
    pub(super) content_key: Zeroizing<[u8; 32]>,
    pub(super) nonce_seed: [u8; 12],
    pub(super) content_key_epoch: u32,
}

pub(super) fn ensure_persisted_upload_identity<S: StoragePort + ?Sized, R: RngPort + ?Sized>(
    storage: &mut S,
    rng: &mut R,
    pending: &mut PendingAttachmentRecord,
    plaintext_sha256: &str,
) -> Result<ResolvedUploadIdentity, SyncError> {
    let reuse = pending
        .upload
        .as_ref()
        .is_some_and(|u| u.plaintext_sha256 == plaintext_sha256);
    if !reuse {
        pending.upload = Some(create_fresh_upload_identity(rng, plaintext_sha256)?);
        upsert_pending_attachment(storage, pending)?;
    }
    let Some(u) = pending.upload.as_ref() else {
        return Err(SyncError::Protocol("missing upload identity".to_owned()));
    };
    let ck: [u8; 32] = decode_canonical_base64(&u.content_key)
        .and_then(|v| v.as_slice().try_into().ok())
        .ok_or_else(|| SyncError::Crypto("persisted attachment content_key invalid".to_owned()))?;
    let iv: [u8; 12] = decode_canonical_base64(&u.iv)
        .and_then(|v| v.as_slice().try_into().ok())
        .ok_or_else(|| SyncError::Crypto("persisted attachment iv invalid".to_owned()))?;
    let ep = u32::try_from(u.content_key_epoch)
        .ok()
        .filter(|&e| e >= 1)
        .ok_or_else(|| SyncError::Crypto("persisted attachment epoch invalid".to_owned()))?;
    Ok(ResolvedUploadIdentity {
        blob_id: u.blob_id.clone(),
        content_key: Zeroizing::new(ck),
        nonce_seed: iv,
        content_key_epoch: ep,
    })
}

fn create_fresh_upload_identity<R: RngPort + ?Sized>(
    rng: &mut R,
    plaintext_sha256: &str,
) -> Result<StagedAttachmentUpload, SyncError> {
    let mut key = Zeroizing::new([0_u8; 32]);
    let mut iv = [0_u8; 12];
    rng.fill_bytes(&mut *key)?;
    rng.fill_bytes(&mut iv)?;
    Ok(StagedAttachmentUpload {
        blob_id: random_uuid_v4(rng)?,
        content_key: encode_canonical_base64(&*key),
        iv: encode_canonical_base64(&iv),
        content_key_epoch: 1,
        plaintext_sha256: plaintext_sha256.to_owned(),
        multipart: None,
    })
}
