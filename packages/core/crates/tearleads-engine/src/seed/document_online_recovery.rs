//! Verified `409` crash-recovery for deterministic online seeded documents and
//! remote sync-refusal notes: fetches and cryptographically verifies the remote
//! `DocumentWriterProjection`, pulls & verifies `WriteHeader` signatures and
//! decrypts remote updates inside a savepoint, checks the founding update
//! (`writerUserId` + `founding_seed_matches` or refusal note prefix), and
//! atomically persists local SQLite rows, history checkpoint, container links,
//! and materialized projections.

use loro::LoroDoc;
use serde_json::Value;
use tearleads_client::ports::{BulkCryptoPort, ClockPort, HttpPort, RngPort, StoragePort};
use tearleads_client::repos::RepoError;
use tearleads_client::repos::documents::{
    DocumentRecord, DocumentSyncFailure, get_document, replace_document_container_links,
    upsert_document,
};
use tearleads_client::repos::history::{
    DocumentHistoryCheckpoint, HistoryUpdateState, get_history_checkpoint,
    list_history_tail_updates, save_history_checkpoint_cas,
};
use zeroize::Zeroizing;

use crate::crdt::document_shape::{
    DocumentAttachment, read_document_kind, read_document_text, read_raw_structured_fields,
};
use crate::crdt::{
    create_document, decode_base64, encode_base64, encode_version_vector,
    export_full_history_snapshot, import_updates,
};
use crate::materializer::{DocumentMaterializationInput, materialize_document_projections};
use crate::sync::SyncError;
use crate::sync::coordinator::SyncLanePorts;
use crate::sync::manifest_epoch::ManifestEpoch;
use crate::sync::mutations::{ContainerMutationContext, GroupPrincipalPolicyRef};
use tearleads_client::projectors::RawFieldValue;

use super::SeedError;
use super::container_metadata_pull::{
    DocPullTarget, pull_and_apply_verified_doc_pages, reconstruct_loro_from_history,
};
use super::container_metadata_retry::derive_effective_access_level;
use super::documents::{PreparedAttachment, SeedDocument};
use super::documents_prepare::founding_seed_matches;
use super::refusals_local::run_seed_in_savepoint;
use super::resilience::{fetch_document_projection_warming_into, with_warmed_signers};

/// Expected founding-content check applied to a `409`-recovered remote document.
pub(super) enum FoundingContentCheck<'a> {
    /// Continuity fixture validated against [`founding_seed_matches`].
    Continuity {
        doc_spec: &'a SeedDocument,
        seed_tag: &'a str,
        prepared: &'a [PreparedAttachment],
    },
    /// Owner self-contact (`self_contact_v1_<fingerprint>`), accepting either a
    /// freshly seeded owner contact or a pre-existing app-bootstrapped `"You"`
    /// self-contact (`kind == "contact"` and `isSelf == "1"`).
    OwnerSelfContact,
    /// Deterministic remote sync-refusal note validated against kind `"note"` and title prefix.
    RefusalNote { expected_title_prefix: &'a str },
}

/// Verified metadata returned after recovering an existing `409` remote document
/// into local SQLite.
pub(super) struct RecoveredOnlineDocument {
    pub(super) document_id: String,
    pub(super) manifest_hash: String,
    pub(super) version_vector: String,
    pub(super) linked_container_id: String,
}

/// Document identity and container placement for `409` recovery.
pub(super) struct OnlineDocRecoveryTarget<'a> {
    pub(super) local_id: &'a str,
    pub(super) document_id: &'a str,
    pub(super) fallback_container_id: &'a str,
    pub(super) container_projection: Option<&'a Value>,
    pub(super) organization_id: &'a str,
}

struct RecoveredDocMeta<'a> {
    manifest_epoch: ManifestEpoch,
    manifest_hash: &'a str,
    effective_access_level: &'a str,
    pulled_commit_lsn: Option<&'a str>,
    linked_container_ids: &'a [&'a str],
}

/// Recovers a deterministic online document after `POST /documents` returned
/// HTTP `409` (e.g. crash between server ack and local save, or fresh DB rerun):
/// verifies the remote `DocumentWriterProjection`, pulls & verifies every remote
/// update inside a savepoint, validates the founding update's author and fixture
/// content (rolling back cleanly on mismatch), and persists local SQLite state.
pub(super) fn recover_409_online_document<S, H, K, C, R>(
    lane: &mut SyncLanePorts<'_, '_, S, H, C, K, R>,
    target: &OnlineDocRecoveryTarget<'_>,
    founding_check: &FoundingContentCheck<'_>,
    mutation_ctx: &ContainerMutationContext<'_>,
    known_keks: &mut tearleads_core::canonical::StringMap<Zeroizing<[u8; 32]>>,
    now_iso: &str,
) -> Result<RecoveredOnlineDocument, SeedError>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
    C: BulkCryptoPort + ?Sized,
    R: RngPort + ?Sized,
{
    let mut warmed = None;
    let doc_projection = fetch_document_projection_warming_into(
        lane.storage,
        lane.client,
        lane.held_citations,
        target.document_id,
        mutation_ctx,
        &mut warmed,
    )?;
    let effective_ctx = with_warmed_signers(mutation_ctx, warmed.as_ref());
    let (manifest_hash, linked_container_ids) =
        extract_verified_doc_manifest_meta(&doc_projection, target.organization_id)?;
    let manifest_epoch = ManifestEpoch::of_projection(&doc_projection)?;
    let effective_access = derive_doc_effective_access(
        &doc_projection,
        &mutation_ctx.author.signer_user_id,
        mutation_ctx.group_policies,
    );

    run_seed_in_savepoint(lane.storage, "seed_recover_409_doc", |tx| {
        let pulled = pull_and_apply_verified_doc_pages(
            tx,
            lane.client,
            lane.crypto,
            lane.rng,
            &DocPullTarget {
                app_kind: "documents",
                local_id: target.local_id,
                document_id: target.document_id,
                extra_container_projection: target.container_projection,
                doc_projection: &doc_projection,
            },
            &effective_ctx,
            known_keks,
        )?;
        if pulled.first_accepted_writer_user_id.as_deref()
            != Some(mutation_ctx.author.signer_user_id.as_str())
        {
            return Err(SeedError::VerificationFailed(format!(
                "existing remote document {} was not founded by {}",
                target.document_id, mutation_ctx.author.signer_user_id
            )));
        }
        let founding_doc = reconstruct_founding_update(tx, target.local_id, target.document_id)?;
        verify_founding_content(&founding_doc, target.document_id, founding_check)?;

        let remote_doc = reconstruct_loro_from_history(
            tx,
            "documents",
            target.local_id,
            format!("recover-409:{}", target.local_id).as_bytes(),
        )?;
        let version_vector = encode_version_vector(&remote_doc);
        let snapshot_b64 = encode_base64(&export_full_history_snapshot(&remote_doc)?);
        let primary_container = linked_container_ids
            .first()
            .map_or(target.fallback_container_id, String::as_str)
            .to_owned();
        let link_refs: Vec<&str> = linked_container_ids.iter().map(String::as_str).collect();

        persist_recovered_document_rows(
            tx,
            target,
            &remote_doc,
            &version_vector,
            &snapshot_b64,
            &RecoveredDocMeta {
                manifest_epoch,
                manifest_hash: &manifest_hash,
                effective_access_level: &effective_access,
                pulled_commit_lsn: pulled.commit_lsn.as_deref(),
                linked_container_ids: &link_refs,
            },
            now_iso,
        )?;

        Ok(RecoveredOnlineDocument {
            document_id: target.document_id.to_owned(),
            manifest_hash,
            version_vector,
            linked_container_id: primary_container,
        })
    })
}

fn reconstruct_founding_update<S: StoragePort + ?Sized>(
    storage: &mut S,
    local_id: &str,
    document_id: &str,
) -> Result<LoroDoc, SeedError> {
    let tail = list_history_tail_updates(storage, "documents", local_id)?;
    let founding_row = tail
        .iter()
        .find(|row| matches!(row.state, HistoryUpdateState::SettledTail { .. }))
        .ok_or_else(|| {
            SeedError::VerificationFailed(format!(
                "existing remote document {document_id} has no verified founding update"
            ))
        })?;
    let bytes = decode_base64(&founding_row.update_data)?;
    let doc = create_document(format!("founding-check:{local_id}").as_bytes())?;
    import_updates(&doc, &[bytes])?;
    Ok(doc)
}

fn extract_verified_doc_manifest_meta(
    doc_projection: &Value,
    expected_org_id: &str,
) -> Result<(String, Vec<String>), SeedError> {
    let dm = doc_projection.get("documentManifest").ok_or_else(|| {
        SeedError::Sync(SyncError::protocol(
            "409 recovery doc projection missing documentManifest",
        ))
    })?;
    let manifest_hash = dm
        .get("manifestHash")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| {
            SeedError::Sync(SyncError::protocol(
                "409 recovery documentManifest missing manifestHash",
            ))
        })?
        .to_owned();
    let state = dm.get("state").ok_or_else(|| {
        SeedError::Sync(SyncError::protocol(
            "409 recovery documentManifest missing state",
        ))
    })?;
    let org_id = state
        .get("organizationId")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| {
            SeedError::Sync(SyncError::protocol(
                "409 recovery documentManifest missing organizationId",
            ))
        })?;
    if org_id != expected_org_id {
        return Err(SeedError::VerificationFailed(format!(
            "existing remote document belongs to organization {org_id}, expected {expected_org_id}"
        )));
    }
    let linked: Vec<String> = state
        .get("linkedContainerIds")
        .and_then(Value::as_array)
        .map(|arr| {
            arr.iter()
                .filter_map(Value::as_str)
                .filter(|s| !s.is_empty())
                .map(str::to_owned)
                .collect()
        })
        .unwrap_or_default();
    if linked.is_empty() {
        return Err(SeedError::VerificationFailed(
            "existing remote document has no linkedContainerIds".to_owned(),
        ));
    }
    Ok((manifest_hash, linked))
}

fn derive_doc_effective_access(
    doc_projection: &Value,
    actor_user_id: &str,
    group_policies: &tearleads_core::canonical::StringMap<GroupPrincipalPolicyRef>,
) -> String {
    let mut best_rank = 0_u8;
    if let Some(paths) = doc_projection
        .get("authorizingContainerPaths")
        .and_then(Value::as_array)
    {
        for path_proj in paths {
            let level = derive_effective_access_level(path_proj, actor_user_id, group_policies);
            let rank = match level.as_str() {
                "admin" => 3,
                "write" => 2,
                _ => 1,
            };
            best_rank = best_rank.max(rank);
        }
    }
    match best_rank {
        3 => "admin".to_owned(),
        2 => "write".to_owned(),
        _ => "read".to_owned(),
    }
}

fn verify_founding_content(
    founding_doc: &LoroDoc,
    document_id: &str,
    check: &FoundingContentCheck<'_>,
) -> Result<(), SeedError> {
    match check {
        FoundingContentCheck::Continuity {
            doc_spec,
            seed_tag,
            prepared,
        } => {
            let expected_intents: Vec<DocumentAttachment> =
                prepared.iter().map(|p| p.intent.clone()).collect();
            if !founding_seed_matches(founding_doc, doc_spec, seed_tag, &expected_intents) {
                return Err(SeedError::VerificationFailed(format!(
                    "existing remote document {document_id} ({}) disagrees with founding Continuity fixture",
                    doc_spec.key
                )));
            }
            Ok(())
        }
        FoundingContentCheck::OwnerSelfContact => {
            let kind = read_document_kind(founding_doc);
            let fields = read_raw_structured_fields(founding_doc);
            let is_self = fields.get("isSelf") == Some(&RawFieldValue::String("1".to_owned()));
            if kind != "contact" || !is_self {
                return Err(SeedError::VerificationFailed(format!(
                    "existing remote self-contact {document_id} disagrees with expected self-contact shape"
                )));
            }
            Ok(())
        }
        FoundingContentCheck::RefusalNote {
            expected_title_prefix,
        } => {
            let kind = read_document_kind(founding_doc);
            let text = read_document_text(founding_doc);
            if kind != "note" || !text.starts_with(expected_title_prefix) {
                return Err(SeedError::VerificationFailed(format!(
                    "existing remote refusal note {document_id} disagrees with expected refusal fixture"
                )));
            }
            Ok(())
        }
    }
}

fn persist_recovered_document_rows<S: StoragePort + ?Sized>(
    tx: &mut S,
    target: &OnlineDocRecoveryTarget<'_>,
    remote_doc: &LoroDoc,
    version_vector: &str,
    snapshot_b64: &str,
    meta: &RecoveredDocMeta<'_>,
    now_iso: &str,
) -> Result<(), SeedError> {
    let primary_container_id = meta
        .linked_container_ids
        .first()
        .copied()
        .unwrap_or(target.fallback_container_id);
    let existing_doc = get_document(tx, "documents", target.local_id)?;
    let last_commit_lsn = meta.pulled_commit_lsn.map(str::to_owned).or_else(|| {
        existing_doc
            .as_ref()
            .and_then(|d| d.last_commit_lsn.clone())
    });
    upsert_document(
        tx,
        &DocumentRecord {
            app_kind: "documents".to_owned(),
            local_id: target.local_id.to_owned(),
            document_id: Some(target.document_id.to_owned()),
            access_epoch: meta.manifest_epoch.get(),
            access_state_hash: Some(meta.manifest_hash.to_owned()),
            effective_access_level: meta.effective_access_level.to_owned(),
            last_commit_lsn,
            pending_base_version: Some(version_vector.to_owned()),
            pull_continuation: None,
            peer_salt: existing_doc.and_then(|doc| doc.peer_salt),
            committed_version: Some(version_vector.to_owned()),
            recovery_generation: 0,
            recovery_document_id: None,
            snapshot_end_version: version_vector.to_owned(),
            restored_from_backup: false,
            sync_failure: DocumentSyncFailure::None,
            updated_at: now_iso.to_owned(),
        },
    )?;
    let prev_rev = get_history_checkpoint(tx, "documents", target.local_id)?.map(|c| c.revision);
    let saved = save_history_checkpoint_cas(
        tx,
        &DocumentHistoryCheckpoint {
            app_kind: "documents".to_owned(),
            local_id: target.local_id.to_owned(),
            snapshot: snapshot_b64.to_owned(),
            end_version_vector: version_vector.to_owned(),
            revision: format!("recovered-409-{}", target.document_id),
            updated_at: now_iso.to_owned(),
        },
        prev_rev.as_deref(),
    )?;
    if !saved {
        return Err(SeedError::Repo(RepoError::Conflict(format!(
            "history checkpoint CAS conflict recovering 409 document {}",
            target.local_id
        ))));
    }
    replace_document_container_links(tx, target.document_id, meta.linked_container_ids, now_iso)?;
    let _ = materialize_document_projections(
        tx,
        remote_doc,
        &DocumentMaterializationInput {
            local_id: target.local_id,
            document_id: Some(target.document_id),
            container_id: Some(primary_container_id),
            organization_id: Some(target.organization_id),
            icon: None,
            updated_at: now_iso,
        },
    )?;
    Ok(())
}
