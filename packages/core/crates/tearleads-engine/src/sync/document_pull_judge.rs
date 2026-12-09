//! Per-update `WriteHeader` verification, DEK commitment checking, decryption,
//! and sequential `ScratchHistory` void judgement (`VoidUpdateProgress.tla`,
//! `ContentKeyCommitment.tla`).

use std::collections::BTreeMap;

use loro::{LoroDoc, PeerID};
use serde_json::{Value, json};
use tearleads_client::ports::{BulkCryptoPort, PortError};
use tearleads_client::repos::verdicts::{
    DocumentPeerPreemption, DocumentVoidStage, DocumentVoidVerdict,
};
use tearleads_core::keying::document::header::{WriteHeaderInput, verify_write_header};
use tearleads_core::keying::{Obligations, read_artifacts};
use zeroize::Zeroizing;

use crate::crdt::{
    EngineCrdtError, create_document_with_peer_id, encode_version_vector, get_import_blob_metadata,
    import_snapshot, import_update_slice, satisfies_version_vector, version_vectors_equal,
};

use super::crypto_dek::derive_document_content_key_commitment;
use super::crypto_records::{
    DocumentRecordDecryptOutcome, DocumentUpdateRecordMeta,
    compute_document_content_record_ciphertext_hash, compute_document_content_record_metadata_hash,
    decrypt_document_loro_update_typed,
};
use super::document_sync_wire::DocumentSyncUpdateWire;
use super::projections_logs::RecoveredDocumentDeks;
use super::{SyncError, artifact_from_json, artifact_undefined, verify_obligations};

/// Default scratch-document rebuild byte budget per pull page (`32 MiB`).
pub const DEFAULT_SCRATCH_REBUILD_BUDGET_BYTES: usize = 32 * 1024 * 1024;

pub(super) struct JudgedPullPage {
    pub(super) scratch: LoroDoc,
    pub(super) accepted: Vec<(String, Zeroizing<Vec<u8>>, String)>,
    pub(super) voids: Vec<DocumentVoidVerdict>,
    pub(super) deferred_ids: Vec<String>,
    pub(super) preemptions: Vec<DocumentPeerPreemption>,
}

pub(super) struct JudgePageContext<'a> {
    pub(super) document_id: &'a str,
    pub(super) organization_id: &'a str,
    pub(super) own_peer_id: PeerID,
    pub(super) own_held_counter: i32,
    pub(super) base_snapshot: &'a [u8],
    pub(super) deks: &'a RecoveredDocumentDeks,
    pub(super) writer_public_keys: &'a BTreeMap<String, Vec<u8>>,
    pub(super) known_final_voids: &'a BTreeMap<String, DocumentVoidStage>,
    pub(super) rebuild_budget_bytes: usize,
}

pub(super) fn judge_pulled_updates_on_scratch<C: BulkCryptoPort + ?Sized>(
    crypto: &C,
    updates: &[DocumentSyncUpdateWire],
    ctx: &JudgePageContext<'_>,
) -> Result<JudgedPullPage, SyncError> {
    let mut scratch = create_document_with_peer_id(ctx.own_peer_id)?;
    import_snapshot(&scratch, ctx.base_snapshot)?;
    let mut scratch_dirty = false;
    let mut budget_left = ctx.rebuild_budget_bytes;

    let mut accepted: Vec<(String, Zeroizing<Vec<u8>>, String)> = Vec::new();
    let mut voids: Vec<DocumentVoidVerdict> = Vec::new();
    let mut deferred_ids: Vec<String> = Vec::new();
    let mut preemptions: Vec<DocumentPeerPreemption> = Vec::new();
    let mut accepted_bytes_total = 0_usize;

    for update in updates {
        if let Some(&stage) = ctx.known_final_voids.get(&update.id) {
            voids.push(DocumentVoidVerdict {
                update_id: update.id.clone(),
                stage,
                message: "this device already voided the update".to_owned(),
                attempts: None,
            });
            continue;
        }
        if !deferred_ids.is_empty() {
            deferred_ids.push(update.id.clone());
            continue;
        }

        let dek = ctx.deks.by_epoch.get(&update.access_epoch).ok_or_else(|| {
            SyncError::Crypto(format!(
                "missing DEK for document {} epoch {}",
                ctx.document_id, update.access_epoch
            ))
        })?;
        verify_update_write_header(update, ctx.organization_id, ctx.writer_public_keys)?;
        assert_envelope_commitment_matches_dek(update, dek)?;

        let plaintext = match decrypt_committed_update(crypto, update, ctx.organization_id, dek)? {
            DecryptVerdict::Plaintext(bytes) => bytes,
            DecryptVerdict::Void(stage, message) => {
                voids.push(DocumentVoidVerdict {
                    update_id: update.id.clone(),
                    stage,
                    message,
                    attempts: None,
                });
                continue;
            }
        };

        if scratch_dirty {
            if let Some(rebuilt) = rebuild_scratch_if_within_budget(
                ctx,
                &accepted,
                accepted_bytes_total,
                &mut budget_left,
            )? {
                scratch = rebuilt;
                scratch_dirty = false;
            } else {
                deferred_ids.push(update.id.clone());
                continue;
            }
        }

        match judge_decrypted_update_on_scratch(
            &scratch,
            update,
            &plaintext,
            ctx.own_peer_id,
            ctx.own_held_counter,
        )? {
            ScratchOutcome::Accepted => {
                accepted_bytes_total = accepted_bytes_total.saturating_add(plaintext.len());
                accepted.push((update.id.clone(), plaintext, update.created_at.clone()));
            }
            ScratchOutcome::Void {
                stage,
                message,
                mutated_scratch,
                preempted_own_peer,
            } => {
                scratch_dirty = mutated_scratch;
                voids.push(DocumentVoidVerdict {
                    update_id: update.id.clone(),
                    stage,
                    message,
                    attempts: None,
                });
                if preempted_own_peer {
                    preemptions.push(build_peer_preemption(update, ctx.own_peer_id));
                }
            }
        }
    }

    if scratch_dirty {
        scratch = rebuild_clean_scratch(ctx, &accepted)?;
    }

    Ok(JudgedPullPage {
        scratch,
        accepted,
        voids,
        deferred_ids,
        preemptions,
    })
}

fn build_peer_preemption(
    update: &DocumentSyncUpdateWire,
    own_peer_id: PeerID,
) -> DocumentPeerPreemption {
    DocumentPeerPreemption {
        update_id: update.id.clone(),
        peer_id: own_peer_id.to_string(),
        writer_user_id: update
            .write_header
            .get("writerUserId")
            .and_then(Value::as_str)
            .map(str::to_owned),
        author_fingerprint: Some(update.author_fingerprint.clone()),
    }
}

fn rebuild_clean_scratch(
    ctx: &JudgePageContext<'_>,
    accepted: &[(String, Zeroizing<Vec<u8>>, String)],
) -> Result<LoroDoc, SyncError> {
    let scratch = create_document_with_peer_id(ctx.own_peer_id)?;
    import_snapshot(&scratch, ctx.base_snapshot)?;
    for (_, bytes, _) in accepted {
        import_update_slice(&scratch, bytes)?;
    }
    Ok(scratch)
}

fn rebuild_scratch_if_within_budget(
    ctx: &JudgePageContext<'_>,
    accepted: &[(String, Zeroizing<Vec<u8>>, String)],
    accepted_bytes_total: usize,
    budget_left: &mut usize,
) -> Result<Option<LoroDoc>, SyncError> {
    let rebuild_cost = ctx.base_snapshot.len().saturating_add(accepted_bytes_total);
    if rebuild_cost > *budget_left {
        return Ok(None);
    }
    *budget_left -= rebuild_cost;
    Ok(Some(rebuild_clean_scratch(ctx, accepted)?))
}

enum DecryptVerdict {
    Plaintext(Zeroizing<Vec<u8>>),
    Void(DocumentVoidStage, String),
}

fn decrypt_committed_update<C: BulkCryptoPort + ?Sized>(
    crypto: &C,
    update: &DocumentSyncUpdateWire,
    organization_id: &str,
    dek: &[u8; 32],
) -> Result<DecryptVerdict, SyncError> {
    let meta = DocumentUpdateRecordMeta {
        organization_id,
        document_id: &update.document_id,
        content_key_epoch: update.access_epoch,
        update_id: &update.id,
        partial_start_vv: &update.partial_start_version_vector,
        partial_end_vv: &update.partial_end_version_vector,
        dependency_vv: &update.dependency_version_vector,
    };
    match decrypt_document_loro_update_typed(
        crypto,
        dek,
        &meta,
        &update.plaintext_hash,
        &update.encrypted_data,
    ) {
        Ok(DocumentRecordDecryptOutcome::Plaintext(bytes)) => Ok(DecryptVerdict::Plaintext(bytes)),
        Ok(DocumentRecordDecryptOutcome::PlaintextIntegrityMismatch) => Ok(DecryptVerdict::Void(
            DocumentVoidStage::PlaintextIntegrity,
            "decrypted Loro update fails keyed plaintextHash verification".to_owned(),
        )),
        Err(SyncError::Port(PortError::CryptoFailed(msg))) => {
            Ok(DecryptVerdict::Void(DocumentVoidStage::Decrypt, msg))
        }
        Err(err) => Err(err),
    }
}

enum ScratchOutcome {
    Accepted,
    Void {
        stage: DocumentVoidStage,
        message: String,
        mutated_scratch: bool,
        preempted_own_peer: bool,
    },
}

fn judge_decrypted_update_on_scratch(
    scratch: &LoroDoc,
    update: &DocumentSyncUpdateWire,
    plaintext: &[u8],
    own_peer: PeerID,
    own_held_counter: i32,
) -> Result<ScratchOutcome, SyncError> {
    let Ok(blob_meta) = get_import_blob_metadata(plaintext) else {
        return Ok(ScratchOutcome::Void {
            stage: DocumentVoidStage::LoroMetadata,
            message: "decrypted update failed Loro blob metadata decode".to_owned(),
            mutated_scratch: false,
            preempted_own_peer: false,
        });
    };
    let meta_matches = version_vectors_equal(
        Some(&blob_meta.partial_start_version_vector),
        Some(&update.partial_start_version_vector),
    )
    .unwrap_or(false)
        && version_vectors_equal(
            Some(&blob_meta.partial_end_version_vector),
            Some(&update.partial_end_version_vector),
        )
        .unwrap_or(false)
        && version_vectors_equal(
            Some(&blob_meta.dependency_version_vector),
            Some(&update.dependency_version_vector),
        )
        .unwrap_or(false);
    if !meta_matches {
        return Ok(ScratchOutcome::Void {
            stage: DocumentVoidStage::LoroMetadata,
            message: "decrypted Loro blob metadata disagrees with signed update bounds".to_owned(),
            mutated_scratch: false,
            preempted_own_peer: false,
        });
    }

    let held_vv = encode_version_vector(scratch);
    if !satisfies_version_vector(Some(&held_vv), &blob_meta.partial_start_version_vector)? {
        return Ok(ScratchOutcome::Void {
            stage: DocumentVoidStage::LoroImport,
            message: "incoming Loro update starts past held version vector".to_owned(),
            mutated_scratch: false,
            preempted_own_peer: false,
        });
    }

    match import_update_slice(scratch, plaintext) {
        Ok(()) => Ok(ScratchOutcome::Accepted),
        Err(EngineCrdtError::ReusedOperationId { peer_id, counter }) => Ok(ScratchOutcome::Void {
            stage: DocumentVoidStage::LoroImport,
            message: format!("incoming update reused op id {counter}@{peer_id}"),
            // Any failed `import_updates` call may leave partial ops or pending
            // dependency entries inside Loro's scratch state, so always mark
            // scratch dirty and force a clean rebuild before the next update.
            mutated_scratch: true,
            preempted_own_peer: peer_id == own_peer && counter < own_held_counter,
        }),
        Err(err) => Ok(ScratchOutcome::Void {
            stage: DocumentVoidStage::LoroImport,
            message: err.to_string(),
            mutated_scratch: true,
            preempted_own_peer: false,
        }),
    }
}

fn verify_update_write_header(
    update: &DocumentSyncUpdateWire,
    organization_id: &str,
    writer_public_keys: &BTreeMap<String, Vec<u8>>,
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
        || update
            .write_header
            .get("contentKeyEpoch")
            .and_then(Value::as_u64)
            != Some(u64::from(update.access_epoch))
    {
        return Err(SyncError::Crypto(
            "writeHeader does not bind update record hashes/epoch".to_owned(),
        ));
    }
    let fp = update
        .write_header
        .get("writerKeyFingerprint")
        .and_then(Value::as_str)
        .ok_or_else(|| {
            SyncError::Protocol("writeHeader missing writerKeyFingerprint".to_owned())
        })?;
    if update.author_fingerprint != fp {
        return Err(SyncError::Crypto(
            "server authorFingerprint disagrees with signed writeHeader.writerKeyFingerprint"
                .to_owned(),
        ));
    }
    let pk = writer_public_keys.get(fp).ok_or_else(|| {
        SyncError::Crypto(format!("missing writer public key for fingerprint {fp}"))
    })?;
    let hdr_art = artifact_from_json(&update.write_header)?;
    let evi_art = artifact_from_json(&json!({
        "expectedObject": {
            "objectKind": "document",
            "objectId": update.document_id,
            "organizationId": organization_id,
        }
    }))?;
    let undef_art = artifact_undefined();
    let mut obligations = Obligations::new();
    let res = read_artifacts(
        [
            (Some(&hdr_art), "header"),
            (Some(&evi_art), "evidence"),
            (Some(&undef_art), "undef"),
        ],
        |[hdr_v, evi_v, undef]| {
            verify_write_header(
                &WriteHeaderInput {
                    header: hdr_v,
                    writer_public_key: pk,
                    evidence: evi_v,
                    paths: [(undef, undef); 2],
                },
                &mut obligations,
            )
            .map(|_| ())
        },
    )?;
    verify_obligations(&obligations)?;
    res?;
    Ok(())
}

fn assert_envelope_commitment_matches_dek(
    update: &DocumentSyncUpdateWire,
    dek: &[u8; 32],
) -> Result<(), SyncError> {
    let env: Value = serde_json::from_str(&update.encrypted_data)
        .map_err(|err| SyncError::Protocol(format!("invalid encryptedData JSON: {err}")))?;
    let claimed = env
        .get("contentKeyCommitment")
        .and_then(Value::as_str)
        .ok_or_else(|| {
            SyncError::Protocol("encryptedData missing contentKeyCommitment".to_owned())
        })?;
    let expected =
        derive_document_content_key_commitment(&update.document_id, update.access_epoch, dek)?;
    if claimed != expected {
        return Err(SyncError::Crypto(
            "reader DEK does not match update envelope contentKeyCommitment".to_owned(),
        ));
    }
    Ok(())
}
