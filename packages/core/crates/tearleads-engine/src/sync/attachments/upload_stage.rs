//! Multipart blob stage persistence, resume verification, and missing-part upload
//! (`multipartUpload.ts` + `multipartStageResolution.ts` + `attachmentUploadResume.ts`).

use tearleads_client::ports::{BulkCryptoPort, ClockPort, HttpPort, RngPort, StoragePort};
use tearleads_client::repos::attachments::{
    PendingAttachmentRecord, StagedAttachmentUpload, StagedMultipartUpload,
    pending_attachment_matches, update_pending_attachment_upload_if_matching,
};
use tearleads_core::keying::base64::{decode_canonical_base64, encode_canonical_base64};
use zeroize::Zeroizing;

use crate::blobs::BlobByteSource;

use super::super::SyncError;
use super::super::crypto_blobs::md5_base64;
use super::super::document_write::random_uuid_v4;
use super::super::http::SyncHttpClient;
use super::super::ids::DocumentId;
use super::envelope::BlobEncryptionPlan;
use super::verify_anchor::verify_self_authored_adopted_binding;
use super::wire_http::{
    get_multipart_blob_stage, initiate_multipart_blob_stage, list_document_attachments,
    request_multipart_part_upload_grant, upload_multipart_part_to_signed_url,
};
use super::wire_types::{
    MAX_MULTIPART_FIRST_PARTS, MultipartFirstPartRequest, MultipartPartUploadGrantWire,
    MultipartStageStatusWire, is_multipart_stage_replaceable,
};
use crate::sync::crawl::containers_types::parse_iso8601_utc_nanos;

const PART_GRANT_EXPIRY_SAFETY_MARGIN_MS: u64 = 30_000;

pub(crate) fn is_part_grant_fresh(grant: &MultipartPartUploadGrantWire, now_ms: u64) -> bool {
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
    SupersededLocalSlot,
}

pub(super) struct StagePorts<
    'a,
    'c,
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
    C: BulkCryptoPort + ?Sized,
    R: RngPort + ?Sized,
> {
    pub(super) storage: &'a mut S,
    pub(super) client: &'a mut SyncHttpClient<'c, H, K>,
    pub(super) crypto: &'a C,
    pub(super) rng: &'a mut R,
}

pub(super) struct StageRequest<'a, Src: BlobByteSource + ?Sized> {
    pub(super) pending: &'a mut PendingAttachmentRecord,
    pub(super) document_id: DocumentId<'a>,
    pub(super) signer_public_key: &'a [u8],
    pub(super) plan: &'a BlobEncryptionPlan,
    pub(super) source: &'a Src,
}

#[derive(Default)]
struct StagePartCache {
    prepared_first_parts: Vec<(u32, Vec<u8>, String)>,
    last_encrypted_chunk: Option<(u32, Vec<u8>)>,
}

pub(super) fn stage_multipart_plan<S, H, K, C, R, Src>(
    ports: StagePorts<'_, '_, S, H, K, C, R>,
    req: StageRequest<'_, Src>,
) -> Result<StageAttempt, SyncError>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
    C: BulkCryptoPort + ?Sized,
    R: RngPort + ?Sized,
    Src: BlobByteSource + ?Sized,
{
    let StagePorts {
        storage,
        client,
        crypto,
        rng,
    } = ports;
    let StageRequest {
        pending,
        document_id,
        signer_public_key,
        plan,
        source,
    } = req;
    let mut cache = StagePartCache::default();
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
                let bindings = list_document_attachments(storage, client, document_id.as_str())?;
                if let Some(active) = bindings
                    .iter()
                    .find(|b| b.slot_id == pending.slot_id && b.blob_id == plan.blob_id)
                {
                    verify_self_authored_adopted_binding(
                        active,
                        document_id.as_str(),
                        &pending.slot_id,
                        plan,
                        signer_public_key,
                    )?;
                    return Ok(StageAttempt::AlreadyBound {
                        binding_id: active.binding_id.clone(),
                    });
                }
                let fresh = create_fresh_upload_identity(rng, &plan.plaintext_sha256)?;
                let updated = update_pending_attachment_upload_if_matching(
                    storage,
                    &pending.local_id,
                    &pending.slot_id,
                    &pending.storage_key,
                    Some(&plan.blob_id),
                    &fresh,
                )?;
                if !updated {
                    return Ok(StageAttempt::SupersededLocalSlot);
                }
                pending.upload = Some(fresh);
                return Ok(StageAttempt::StageUnavailableRecovered);
            }
            Err(err) => return Err(err),
        }
    } else {
        if !pending_attachment_matches(
            storage,
            &pending.local_id,
            &pending.slot_id,
            &pending.storage_key,
            Some(&plan.blob_id),
        )? {
            return Ok(StageAttempt::SupersededLocalSlot);
        }
        initiate_fresh_stage(client, crypto, plan, source, &mut cache)?
    };
    if !persist_stage_id(
        storage,
        pending,
        &plan.blob_id,
        plan.layout.transport_part_size,
        &stage.stage_id,
    )? {
        return Ok(StageAttempt::SupersededLocalSlot);
    }
    if stage.completed {
        return Ok(StageAttempt::Staged {
            stage_id: stage.stage_id,
            parts_uploaded: 0,
        });
    }
    let parts_uploaded = upload_missing_parts(client, crypto, plan, source, &stage, &mut cache)?;
    Ok(StageAttempt::Staged {
        stage_id: stage.stage_id,
        parts_uploaded,
    })
}

pub(crate) fn prepare_first_stage_parts<C, Src>(
    crypto: &C,
    plan: &BlobEncryptionPlan,
    source: &Src,
    first_count: usize,
    prepared_first_parts: &mut Vec<(u32, Vec<u8>, String)>,
    last_encrypted_chunk: &mut Option<(u32, Vec<u8>)>,
) -> Result<Vec<MultipartFirstPartRequest>, SyncError>
where
    C: BulkCryptoPort + ?Sized,
    Src: BlobByteSource + ?Sized,
{
    let mut first_reqs = Vec::with_capacity(first_count);
    for idx in 0..first_count {
        let part_num = u32::try_from(idx + 1).unwrap_or(1);
        let bytes =
            plan.encrypt_transport_part_cached(crypto, source, idx, last_encrypted_chunk)?;
        let md5 = md5_base64(&bytes);
        first_reqs.push(MultipartFirstPartRequest {
            part_number: part_num,
            byte_length: bytes.len(),
            content_md5: md5.clone(),
        });
        prepared_first_parts.push((part_num, bytes, md5));
    }
    Ok(first_reqs)
}

fn initiate_fresh_stage<H, K, C, Src>(
    client: &mut SyncHttpClient<'_, H, K>,
    crypto: &C,
    plan: &BlobEncryptionPlan,
    source: &Src,
    cache: &mut StagePartCache,
) -> Result<MultipartStageStatusWire, SyncError>
where
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
    C: BulkCryptoPort + ?Sized,
    Src: BlobByteSource + ?Sized,
{
    let first_count = plan.layout.part_count.min(MAX_MULTIPART_FIRST_PARTS);
    let first_reqs = prepare_first_stage_parts(
        crypto,
        plan,
        source,
        first_count,
        &mut cache.prepared_first_parts,
        &mut cache.last_encrypted_chunk,
    )?;
    initiate_multipart_blob_stage(
        client,
        &plan.organization_id,
        plan.encrypted_byte_length,
        &plan.encrypted_sha256,
        &first_reqs,
    )
}

pub(crate) fn persist_stage_id<S: StoragePort + ?Sized>(
    storage: &mut S,
    pending: &mut PendingAttachmentRecord,
    expected_blob_id: &str,
    transport_part_size: usize,
    stage_id: &str,
) -> Result<bool, SyncError> {
    if let Some(ref mut upload) = pending.upload {
        let part_size_i64 = i64::try_from(transport_part_size).unwrap_or(i64::MAX);
        if upload.multipart.as_ref().map(|m| m.stage_id.as_str()) != Some(stage_id) {
            let mut next = upload.clone();
            next.multipart = Some(StagedMultipartUpload {
                part_size: part_size_i64,
                stage_id: stage_id.to_owned(),
            });
            let updated = update_pending_attachment_upload_if_matching(
                storage,
                &pending.local_id,
                &pending.slot_id,
                &pending.storage_key,
                Some(expected_blob_id),
                &next,
            )?;
            if !updated {
                return Ok(false);
            }
            *upload = next;
        }
    }
    Ok(true)
}

fn upload_missing_parts<H, K, C, Src>(
    client: &mut SyncHttpClient<'_, H, K>,
    crypto: &C,
    plan: &BlobEncryptionPlan,
    source: &Src,
    stage: &MultipartStageStatusWire,
    cache: &mut StagePartCache,
) -> Result<usize, SyncError>
where
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
    C: BulkCryptoPort + ?Sized,
    Src: BlobByteSource + ?Sized,
{
    let uploaded_by_num: Vec<(u32, usize)> = stage
        .uploaded_parts
        .iter()
        .map(|p| (p.part_number, p.byte_length))
        .collect();
    let mut parts_uploaded = 0_usize;
    for part_idx in 0..plan.layout.part_count {
        let part_num = u32::try_from(part_idx + 1).unwrap_or(1);
        let expected_len = plan.layout.part_byte_length(part_idx)?;
        if uploaded_by_num
            .iter()
            .any(|&(n, len)| n == part_num && len == expected_len)
        {
            continue;
        }
        let (part_bytes, md5) = if let Some(pos) = cache
            .prepared_first_parts
            .iter()
            .position(|(n, _, _)| *n == part_num)
        {
            let (_, bytes, md5) = cache.prepared_first_parts.swap_remove(pos);
            (bytes, md5)
        } else {
            let bytes = plan.encrypt_transport_part_cached(
                crypto,
                source,
                part_idx,
                &mut cache.last_encrypted_chunk,
            )?;
            let md5 = md5_base64(&bytes);
            (bytes, md5)
        };
        let grant = if let Some(pre_grant) = stage
            .initial_part_grants
            .iter()
            .find(|g| g.part_number == part_num)
            && pre_grant.byte_length == part_bytes.len()
            && pre_grant.content_md5 == md5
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

pub(crate) struct ResolvedUploadIdentity {
    pub(crate) blob_id: String,
    pub(crate) content_key: Zeroizing<[u8; 32]>,
    pub(crate) nonce_seed: [u8; 12],
    pub(crate) content_key_epoch: u32,
}

pub(crate) fn ensure_persisted_upload_identity<S: StoragePort + ?Sized, R: RngPort + ?Sized>(
    storage: &mut S,
    rng: &mut R,
    pending: &mut PendingAttachmentRecord,
    plaintext_sha256: &str,
) -> Result<Option<ResolvedUploadIdentity>, SyncError> {
    let reuse = pending
        .upload
        .as_ref()
        .is_some_and(|u| u.plaintext_sha256 == plaintext_sha256);
    if !reuse {
        let expected_blob_id = pending.upload.as_ref().map(|u| u.blob_id.as_str());
        let fresh = create_fresh_upload_identity(rng, plaintext_sha256)?;
        let updated = update_pending_attachment_upload_if_matching(
            storage,
            &pending.local_id,
            &pending.slot_id,
            &pending.storage_key,
            expected_blob_id,
            &fresh,
        )?;
        if !updated {
            return Ok(None);
        }
        pending.upload = Some(fresh);
    }
    let Some(u) = pending.upload.as_ref() else {
        return Err(SyncError::protocol("missing upload identity"));
    };
    let ck_vec = Zeroizing::new(
        decode_canonical_base64(&u.content_key)
            .ok_or_else(|| SyncError::crypto("persisted attachment content_key invalid"))?,
    );
    let mut content_key = Zeroizing::new([0_u8; 32]);
    if ck_vec.len() != 32 {
        return Err(SyncError::crypto(
            "persisted attachment content_key invalid",
        ));
    }
    content_key.copy_from_slice(&ck_vec);
    let iv: [u8; 12] = decode_canonical_base64(&u.iv)
        .and_then(|v| v.as_slice().try_into().ok())
        .ok_or_else(|| SyncError::crypto("persisted attachment iv invalid"))?;
    let ep = u32::try_from(u.content_key_epoch)
        .ok()
        .filter(|&e| e >= 1)
        .ok_or_else(|| SyncError::crypto("persisted attachment epoch invalid"))?;
    Ok(Some(ResolvedUploadIdentity {
        blob_id: u.blob_id.clone(),
        content_key,
        nonce_seed: iv,
        content_key_epoch: ep,
    }))
}

pub(crate) fn create_fresh_upload_identity<R: RngPort + ?Sized>(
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
