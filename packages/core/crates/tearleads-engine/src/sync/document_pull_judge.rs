//! Per-update `WriteHeader` verification, DEK commitment checking, decryption,
//! and sequential `ScratchHistory` void judgement (`VoidUpdateProgress.tla`,
//! `ContentKeyCommitment.tla`).
//!
//! Pure-Rust `loro-rs` surfaces decode/import errors as deterministic
//! `EngineCrdtError` values, which become final `DocumentVoidStage::LoroImport`
//! verdicts. The `LoroRuntime` stage and `MAX_LORO_RUNTIME_ATTEMPTS` cap remain
//! supported by `tearleads-client::repos::verdicts` for host-level trap /
//! panic-recovery callers (e.g. WASM host runtime failures).

use loro::{LoroDoc, PeerID};
use serde_json::Value;
use tearleads_client::ports::BulkCryptoPort;
use tearleads_client::repos::RepoError;
use tearleads_client::repos::documents::{DocumentRecord, DocumentSyncFailure};
use tearleads_client::repos::verdicts::{
    DocumentPeerPreemption, DocumentVoidStage, DocumentVoidVerdict, PullPageKind, PullPagePosition,
};
use zeroize::Zeroizing;

use crate::crdt::{
    EngineCrdtError, create_document_with_peer_id, encode_version_vector, get_import_blob_metadata,
    import_snapshot, import_update_slice, merge_version_vectors, satisfies_version_vector,
    version_vectors_equal,
};

use super::SyncError;
use super::crypto_records::{
    DocumentRecordDecryptOutcome, DocumentUpdateRecordMeta, decrypt_document_loro_update_typed,
};
use super::document_pull::ApplyPulledPageInput;
use super::document_sync_wire::{
    DocumentSyncResponseWire, DocumentSyncUpdateWire, DocumentWriteAuthorizationEvidence,
};
use super::document_write::verify_update_write_header;
use super::projections_logs::RecoveredDocumentDeks;

/// Default scratch-document rebuild byte budget per pull page (`32 MiB`).
pub const DEFAULT_SCRATCH_REBUILD_BUDGET_BYTES: usize = 32 * 1024 * 1024;

pub(super) struct AcceptedRemoteUpdate {
    pub(super) id: String,
    pub(super) plaintext: Zeroizing<Vec<u8>>,
    pub(super) created_at: String,
    pub(super) partial_start_vv: String,
    pub(super) partial_end_vv: String,
}

pub(super) struct JudgedPullPage {
    pub(super) scratch: LoroDoc,
    pub(super) accepted: Vec<AcceptedRemoteUpdate>,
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
    pub(super) writer_public_keys: &'a super::WriterKeyMap,
    pub(super) document_authorizations:
        &'a tearleads_core::canonical::StringMap<DocumentWriteAuthorizationEvidence>,
    pub(super) known_final_voids: &'a tearleads_core::canonical::StringMap<DocumentVoidStage>,
    pub(super) rebuild_budget_bytes: usize,
}

/// Explicit state machine governing scratch-document cleanliness and rebuild
/// deferral: once `Deferring` is entered (budget exhausted while dirty), no
/// further update on the page may be judged.
enum ScratchJudgeState {
    Clean { budget_left: usize },
    Dirty { budget_left: usize },
    Deferring,
}

pub(super) fn judge_pulled_updates_on_scratch<C: BulkCryptoPort + ?Sized>(
    crypto: &C,
    updates: &[DocumentSyncUpdateWire],
    ctx: &JudgePageContext<'_>,
) -> Result<JudgedPullPage, SyncError> {
    let mut scratch = create_document_with_peer_id(ctx.own_peer_id)?;
    import_snapshot(&scratch, ctx.base_snapshot)?;
    let mut judge_mode = ScratchJudgeState::Clean {
        budget_left: ctx.rebuild_budget_bytes,
    };

    let mut accepted: Vec<AcceptedRemoteUpdate> = Vec::new();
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
        if matches!(judge_mode, ScratchJudgeState::Deferring) {
            deferred_ids.push(update.id.clone());
            continue;
        }

        let plaintext = match verify_and_decrypt_update(crypto, update, ctx)? {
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

        let Some(budget_left) = prepare_clean_scratch(
            ctx,
            &mut scratch,
            &mut judge_mode,
            &accepted,
            accepted_bytes_total,
        )?
        else {
            deferred_ids.push(update.id.clone());
            continue;
        };

        match judge_decrypted_update_on_scratch(
            &scratch,
            update,
            &plaintext,
            ctx.own_peer_id,
            ctx.own_held_counter,
        )? {
            ScratchOutcome::Accepted => {
                accepted_bytes_total = accepted_bytes_total.saturating_add(plaintext.len());
                accepted.push(AcceptedRemoteUpdate {
                    id: update.id.clone(),
                    plaintext,
                    created_at: update.created_at.clone(),
                    partial_start_vv: update.partial_start_version_vector.clone(),
                    partial_end_vv: update.partial_end_version_vector.clone(),
                });
            }
            ScratchOutcome::Void {
                stage,
                message,
                mutated_scratch,
                preempted_own_peer,
            } => {
                if mutated_scratch {
                    judge_mode = ScratchJudgeState::Dirty { budget_left };
                }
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

    // Returning a clean, untainted `LoroDoc` is a mandatory safety invariant
    // before persisting frontiers or projections, so if the last judged update
    // dirtied `scratch` (or entered `Deferring`), perform one final rebuild
    // from `base_snapshot + accepted` (bounded by the 64-update / 16 MiB page cap).
    if !matches!(judge_mode, ScratchJudgeState::Clean { .. }) {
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

fn prepare_clean_scratch(
    ctx: &JudgePageContext<'_>,
    scratch: &mut LoroDoc,
    judge_mode: &mut ScratchJudgeState,
    accepted: &[AcceptedRemoteUpdate],
    accepted_bytes_total: usize,
) -> Result<Option<usize>, SyncError> {
    match *judge_mode {
        ScratchJudgeState::Clean { budget_left } => Ok(Some(budget_left)),
        ScratchJudgeState::Dirty { mut budget_left } => {
            if let Some(rebuilt) = rebuild_scratch_if_within_budget(
                ctx,
                accepted,
                accepted_bytes_total,
                &mut budget_left,
            )? {
                *scratch = rebuilt;
                *judge_mode = ScratchJudgeState::Clean { budget_left };
                Ok(Some(budget_left))
            } else {
                *judge_mode = ScratchJudgeState::Deferring;
                Ok(None)
            }
        }
        ScratchJudgeState::Deferring => Ok(None),
    }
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
    accepted: &[AcceptedRemoteUpdate],
) -> Result<LoroDoc, SyncError> {
    let scratch = create_document_with_peer_id(ctx.own_peer_id)?;
    import_snapshot(&scratch, ctx.base_snapshot)?;
    for row in accepted {
        import_update_slice(&scratch, &row.plaintext)?;
    }
    Ok(scratch)
}

fn rebuild_scratch_if_within_budget(
    ctx: &JudgePageContext<'_>,
    accepted: &[AcceptedRemoteUpdate],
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

fn verify_and_decrypt_update<C: BulkCryptoPort + ?Sized>(
    crypto: &C,
    update: &DocumentSyncUpdateWire,
    ctx: &JudgePageContext<'_>,
) -> Result<DecryptVerdict, SyncError> {
    let key_epoch = update.content_key_epoch();
    let dek = ctx.deks.by_epoch.get(&key_epoch).ok_or_else(|| {
        SyncError::Crypto(format!(
            "missing DEK for document {} epoch {key_epoch}",
            ctx.document_id
        ))
    })?;
    verify_update_write_header(
        update,
        ctx.organization_id,
        ctx.writer_public_keys,
        ctx.document_authorizations,
    )?;
    // `decrypt_document_loro_update_typed` checks `contentKeyCommitment`
    // against `dek` before invoking AES-256-GCM and returns `Err(SyncError::Crypto)`
    // on mismatch (never voiding the update).
    decrypt_committed_update(crypto, update, ctx.organization_id, key_epoch, dek)
}

fn decrypt_committed_update<C: BulkCryptoPort + ?Sized>(
    crypto: &C,
    update: &DocumentSyncUpdateWire,
    organization_id: &str,
    content_key_epoch: u32,
    dek: &[u8; 32],
) -> Result<DecryptVerdict, SyncError> {
    let meta = DocumentUpdateRecordMeta {
        organization_id,
        document_id: &update.document_id,
        content_key_epoch,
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
        Ok(DocumentRecordDecryptOutcome::AeadRefused(msg)) => {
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

pub(super) fn build_updated_document_row(
    existing: Option<DocumentRecord>,
    response: &DocumentSyncResponseWire,
    input: &ApplyPulledPageInput<'_>,
    final_frontier: &str,
    accepted_end_vvs: &[&str],
    no_deferred: bool,
) -> Result<DocumentRecord, RepoError> {
    let mut doc_row = existing.unwrap_or_else(|| DocumentRecord {
        app_kind: input.app_kind.to_owned(),
        local_id: input.local_id.to_owned(),
        document_id: Some(response.document_id.clone()),
        access_epoch: 1,
        access_state_hash: None,
        effective_access_level: "read".to_owned(),
        last_commit_lsn: None,
        pending_base_version: None,
        pull_continuation: None,
        peer_salt: input.new_row_salt.map(str::to_owned),
        committed_version: None,
        recovery_generation: 0,
        recovery_document_id: None,
        snapshot_end_version: String::new(),
        restored_from_backup: false,
        sync_failure: DocumentSyncFailure::None,
        updated_at: input.now_iso.to_owned(),
    });
    doc_row.document_id = Some(response.document_id.clone());
    if response.commit_lsn_tracked
        && let Some(ref lsn) = response.commit_lsn
    {
        doc_row.last_commit_lsn = Some(lsn.clone());
    }
    doc_row.pull_continuation = if no_deferred {
        response.pull_page.next_cursor.clone()
    } else {
        None
    };
    doc_row.snapshot_end_version = if doc_row.snapshot_end_version.is_empty() {
        final_frontier.to_owned()
    } else if doc_row.snapshot_end_version == final_frontier
        || satisfies_version_vector(Some(doc_row.snapshot_end_version.as_str()), final_frontier)
            .unwrap_or(false)
    {
        doc_row.snapshot_end_version
    } else {
        merge_version_vectors(&[doc_row.snapshot_end_version.as_str(), final_frontier]).map_err(
            |err| RepoError::CorruptRow {
                table: "documents",
                column: "snapshot_end_version",
                detail: err.to_string(),
            },
        )?
    };
    // Raise `committed_version` strictly from accepted remote update spans,
    // NEVER from `final_frontier` (which includes unsent local queued ops).
    if !accepted_end_vvs.is_empty() {
        let mut all_vvs = Vec::with_capacity(accepted_end_vvs.len() + 1);
        if let Some(prev) = doc_row.committed_version.as_deref() {
            all_vvs.push(prev);
        }
        all_vvs.extend_from_slice(accepted_end_vvs);
        let merged = merge_version_vectors(&all_vvs).map_err(|err| RepoError::CorruptRow {
            table: "documents",
            column: "committed_version",
            detail: err.to_string(),
        })?;
        doc_row.committed_version = Some(merged);
    }
    input.now_iso.clone_into(&mut doc_row.updated_at);
    Ok(doc_row)
}

pub(super) fn build_pull_page_position(
    response: &DocumentSyncResponseWire,
    input: &ApplyPulledPageInput<'_>,
    has_deferred: bool,
) -> PullPagePosition {
    let p = &response.pull_page;
    let kind = match (has_deferred, input.is_first_page, p.has_more) {
        (true, _, _) => PullPageKind::Held,
        (false, true, false) => PullPageKind::Single,
        (false, true, true) => PullPageKind::First,
        (false, false, false) => PullPageKind::Last,
        (false, false, true) => PullPageKind::Middle,
    };
    PullPagePosition {
        kind,
        sent_cursor: input.sent_processed_cursor.map(str::to_owned),
        through_update_count: p.through_update_count,
        through_update_id: p.through_update_id.clone(),
    }
}
