//! Helper routines for document link-set mutations: path reference builders,
//! attachment blob rewraps, local ack persistence, and `document.placement`
//! local-intent replay.

use serde_json::{Value, json};
use tearleads_client::ports::{BulkCryptoPort, ClockPort, HttpPort, RngPort, StoragePort};
use tearleads_client::repos::container_access::recompute_documents_effective_access_for_server_ids;
use tearleads_client::repos::document_runtime::list_intent_link_targets;
use tearleads_client::repos::documents::{
    find_document_by_server_id, replace_document_container_links, upsert_document,
};
use tearleads_client::repos::intent_ops::{
    RecordIntentErrorCas, delete_local_intent_cas, get_local_intent, record_local_intent_error_cas,
};
use tearleads_client::repos::intents::{LocalIntentLane, LocalIntentRecord, LocalIntentSyncStatus};
use tearleads_client::repos::run_in_savepoint;
use tearleads_core::canonical::StringSet;
use zeroize::Zeroizing;

use crate::editing::cancelled_moves::is_cancelled;
use crate::editing::document_relink_intent::request_revalidation_for_unreconciled_parked_move;

use crate::sync::SyncError;
use crate::sync::attachments::{BlobAttachmentSummaryWire, unwrap_blob_content_key_from_targets};
use crate::sync::crawl::cancelled_moves::{placement_needs_fresh_head, settle_cancelled_placement};
use crate::sync::crawl::refuted_roles::{
    capture_destination_roles, check_captured_destination_role,
};
use crate::sync::documents::document_link_set::attachments::LinkedAttachments;
use crate::sync::documents::document_link_set::{DocumentLinkSetOp, mutate_document_link_set};
use crate::sync::documents::document_link_set_blobs::wrap_missing_blob_targets;
use crate::sync::documents::document_stale_heal_support::{VerifiedDocWrapTarget, req_field};
use crate::sync::folders::folder_key_currency::FolderPublicKey;
use crate::sync::held_placements::{VerifiedDocumentHeadRef, decide_places_by_head};
use crate::sync::mutations::wire_types::classify_parkable_move_error;
use crate::sync::proj::projections_citations::HeldProjectionCitations;
use crate::sync::runner::executor::DefaultSyncLaneExecutor;
use crate::sync::runner::executor_doc_adopt_cleanup::leave_foreign_document_before_move;
use crate::sync::runner::executor_doc_adopt_move::extract_adopted_manifest_meta;
use crate::sync::runner::executor_doc_purge::store_links_of_head;
use crate::sync::steps::policy::step_projection_checkpoints::document_manifest_is_current;
use crate::sync::transport::http::SyncHttpClient;
use crate::sync::transport::manifest_epoch::ManifestEpoch;

pub(in crate::sync) fn target_wrap_from_container_projection(
    container_projection: &Value,
) -> Result<VerifiedDocWrapTarget, SyncError> {
    let levels = |field: &str| {
        container_projection
            .get(field)
            .and_then(Value::as_array)
            .map_or(&[][..], Vec::as_slice)
    };
    let (path, keks) = (levels("path"), levels("containerKeks"));
    let leaf_bundle = path
        .last()
        .ok_or_else(|| SyncError::protocol("container projection missing leaf bundle"))?;
    let leaf_kek = keks
        .last()
        .ok_or_else(|| SyncError::protocol("container projection missing leaf containerKek"))?;
    let state = leaf_bundle
        .get("state")
        .ok_or_else(|| SyncError::protocol("container leaf bundle missing state"))?;
    let id = req_field(state, "containerId", "container leaf state")?.to_owned();
    let manifest_hash = req_field(leaf_bundle, "manifestHash", "container leaf bundle")?.to_owned();
    let public_key = FolderPublicKey::of_path(path, keks)?;
    let key_epoch_id = req_field(leaf_kek, "containerKeyEpochId", "container leaf kek")?.to_owned();
    let key_epoch_u64 = leaf_kek
        .get("containerKeyEpoch")
        .and_then(Value::as_u64)
        .filter(|&e| e >= 1)
        .ok_or_else(|| {
            SyncError::protocol("container leaf kek missing positive containerKeyEpoch")
        })?;
    let key_epoch = u32::try_from(key_epoch_u64)
        .map_err(|_| SyncError::protocol("containerKeyEpoch exceeds u32"))?;
    Ok(VerifiedDocWrapTarget {
        id,
        manifest_hash,
        key_epoch_id,
        key_epoch,
        public_key,
    })
}

#[allow(clippy::too_many_arguments)]
pub(in crate::sync) fn prepare_blob_rewraps<S, H, K, C, R>(
    storage: &mut S,
    client: &mut SyncHttpClient<'_, H, K>,
    crypto: &C,
    rng: &mut R,
    caller_keys: &crate::sync::mutations::wraps::CallerUnwrapKeys,
    doc_proj: &Value,
    document_id: &str,
    organization_id: &str,
    current_linked: &[String],
    next_targets: &[VerifiedDocWrapTarget],
    collected_keks: &mut tearleads_core::canonical::StringMap<Zeroizing<[u8; 32]>>,
    attachments: &mut LinkedAttachments,
) -> Result<Vec<Value>, SyncError>
where
    S: tearleads_client::ports::StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
    C: tearleads_client::ports::BulkCryptoPort + ?Sized,
    R: RngPort + ?Sized,
{
    let LinkedAttachments { bound, proven } = attachments;
    let mut by_blob: tearleads_core::canonical::StringMap<(u32, Vec<Value>)> =
        tearleads_core::canonical::StringMap::new();
    let mut hydrated_history = false;
    for attachment in &*bound {
        let binding = attachment.listed();
        let mut target_envelopes = Vec::with_capacity(next_targets.len());
        let mut missing_targets = Vec::new();
        let mut retained_key: Option<Zeroizing<[u8; 32]>> = None;
        for t in next_targets {
            if current_linked.iter().any(|cid| cid == &t.id)
                && let Some(retained) =
                    find_retained_blob_target(binding, document_id, t, collected_keks)?
            {
                if let Some(key) = retained.unwrapped {
                    if let Some(prev) = &retained_key
                        && **prev != *key
                    {
                        return Err(SyncError::crypto(
                            "blob content-key targets unwrap to conflicting keys",
                        ));
                    }
                    retained_key = Some(key);
                }
                target_envelopes.push(retained.envelope);
            } else {
                missing_targets.push(t);
            }
        }
        // Per `formal/tla/document-sync/AttachmentKeyReachability.tla`
        // (`RetainedTargetsNeedCiphertext = FALSE`, `LinkedDocumentCanUnlink`),
        // retaining already-linked envelopes when `missing_targets` is empty
        // (e.g. `document.unlink` with no KEK rotation) deliberately avoids
        // downloading blob ciphertext so an unavailable blob cannot block
        // removing a link. Any new wrap (`Link` or post-rekey target) enters
        // `wrap_missing_blob_targets`, which runs `ProvenKeys::check` against
        // the signed ciphertext and cross-checks `retained_key`.
        if !missing_targets.is_empty() {
            let wrapped = wrap_missing_blob_targets(
                storage,
                client,
                crypto,
                rng,
                caller_keys,
                doc_proj,
                document_id,
                organization_id,
                attachment,
                proven,
                &missing_targets,
                retained_key.as_ref(),
                collected_keks,
                &mut hydrated_history,
            )?;
            target_envelopes.extend(wrapped);
        }
        if let Some(entry) =
            by_blob.get_or_insert_with(&binding.blob_id, || (binding.content_key_epoch, Vec::new()))
        {
            if entry.0 != binding.content_key_epoch {
                return Err(SyncError::Protocol(format!(
                    "attachment blob {} contentKeyEpoch changed during relink",
                    binding.blob_id
                )));
            }
            entry.1.extend(target_envelopes);
        }
    }
    Ok(by_blob
        .into_sorted_vec()
        .into_iter()
        .map(|(blob_id, (epoch, targets))| {
            json!({
                "blobId": blob_id,
                "contentKeyEpoch": epoch,
                "targets": targets,
            })
        })
        .collect())
}

struct RetainedBlobTarget {
    envelope: Value,
    unwrapped: Option<Zeroizing<[u8; 32]>>,
}

fn find_retained_blob_target(
    binding: &BlobAttachmentSummaryWire,
    document_id: &str,
    target: &VerifiedDocWrapTarget,
    collected_keks: &tearleads_core::canonical::StringMap<Zeroizing<[u8; 32]>>,
) -> Result<Option<RetainedBlobTarget>, SyncError> {
    let matches_target = |cand: &Value| {
        cand.get("bindingId").and_then(Value::as_str) == Some(binding.binding_id.as_str())
            && cand.get("documentId").and_then(Value::as_str) == Some(document_id)
            && cand.get("containerId").and_then(Value::as_str) == Some(target.id.as_str())
            && cand.get("containerKeyEpochId").and_then(Value::as_str)
                == Some(target.key_epoch_id.as_str())
    };
    // Only retain targets committed in the verified `blobKekTargets` projection.
    let anchored = binding
        .blob_kek_targets
        .get("targets")
        .and_then(Value::as_array)
        .is_some_and(|arr| arr.iter().any(matches_target));
    if !anchored {
        return Ok(None);
    }
    let Some(arr) = binding
        .content_key_bundle
        .get("targets")
        .and_then(Value::as_array)
    else {
        return Ok(None);
    };
    let mut matched: Option<&Value> = None;
    for cand in arr.iter().filter(|cand| matches_target(cand)) {
        if matched.is_some() {
            return Err(SyncError::crypto(
                "duplicate attachment content-key target envelope",
            ));
        }
        matched = Some(cand);
    }
    let Some(cand) = matched else {
        return Ok(None);
    };
    let unwrapped = if collected_keks.contains_key(&target.key_epoch_id) {
        let parsed =
            crate::sync::attachments::parse_blob_wrapped_key_targets(std::slice::from_ref(cand));
        Some(unwrap_blob_content_key_from_targets(
            crate::sync::ids::BlobId::new(&binding.blob_id),
            binding.content_key_epoch,
            &binding.binding_id,
            crate::sync::ids::DocumentId::new(document_id),
            &parsed,
            collected_keks,
        )?)
    } else {
        None
    };
    let mut cloned = cand.clone();
    if let Some(obj) = cloned.as_object_mut() {
        obj.insert(
            "containerManifestHash".to_owned(),
            Value::String(target.manifest_hash.clone()),
        );
        obj.insert(
            "containerKeyEpoch".to_owned(),
            Value::from(target.key_epoch),
        );
    }
    Ok(Some(RetainedBlobTarget {
        envelope: cloned,
        unwrapped,
    }))
}

pub(in crate::sync) fn carry_existing_doc_target_envelope(
    existing_bundle_targets: &[Value],
    target: &VerifiedDocWrapTarget,
) -> Option<Value> {
    for cand in existing_bundle_targets {
        if cand.get("containerId").and_then(Value::as_str) == Some(target.id.as_str())
            && cand.get("containerKeyEpochId").and_then(Value::as_str)
                == Some(target.key_epoch_id.as_str())
            && cand.get("containerManifestHash").and_then(Value::as_str)
                == Some(target.manifest_hash.as_str())
        {
            return Some(cand.clone());
        }
    }
    None
}

pub(in crate::sync) fn persist_link_set_local_ack<S: StoragePort + ?Sized>(
    storage: &mut S,
    app_kind: &str,
    document_id: &str,
    linked_ids: &[String],
    manifest_hash: &str,
    manifest_epoch: ManifestEpoch,
    now_iso: &str,
) -> Result<(), SyncError> {
    let refs: Vec<&str> = linked_ids.iter().map(String::as_str).collect();
    replace_document_container_links(storage, document_id, &refs, now_iso)?;
    if let Some(mut row) = find_document_by_server_id(storage, app_kind, document_id)? {
        row.access_epoch = manifest_epoch.get();
        row.access_state_hash = Some(manifest_hash.to_owned());
        now_iso.clone_into(&mut row.updated_at);
        let _ = upsert_document(storage, &row)?;
    }
    Ok(())
}

/// Replays one queued `document.placement` local intent against the server,
/// executing all `Link` targets first, then `Unlink` targets (and any unmentioned
/// containers when `replace_linked_containers` is set), settling via CAS on
/// success or parking on permanent 4xx refusal.
///
/// # Errors
/// Returns [`SyncError`] only on transient network/5xx/storage failures.
#[allow(clippy::too_many_arguments)]
pub fn replay_document_placement_intent<S, H, K, C, R>(
    exec: &mut DefaultSyncLaneExecutor,
    storage: &mut S,
    client: &mut SyncHttpClient<'_, H, K>,
    crypto: &C,
    rng: &mut R,
    held: &mut HeldProjectionCitations,
    intent: &LocalIntentRecord,
    now_iso: &str,
) -> Result<bool, SyncError>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
    C: BulkCryptoPort + ?Sized,
    R: RngPort + ?Sized,
{
    let targets = list_intent_link_targets(storage, std::slice::from_ref(&intent.id))?
        .remove(&intent.id)
        .unwrap_or_default();
    if placement_needs_fresh_head(intent, &targets) {
        exec.remove_verified_doc_projection(&intent.subject_id);
    }
    let folders = |wanted: bool| {
        let matching = targets.iter().filter(|t| t.operation.is_wanted() == wanted);
        StringSet::from_iter(matching.map(|t| t.container_id.clone()))
    };
    let (mut links, mut unlinks) = (folders(true), folders(false));
    if links.is_empty() && unlinks.is_empty() {
        links.insert(intent.target_container_id.clone());
        if let Some(ref src) = intent.source_container_id
            && src != &intent.target_container_id
        {
            unlinks.insert(src.clone());
        }
    }
    // Earlier versions could store such an entry: the note is to leave the folder that
    // it is to be in. Nothing is sent, so it also stays where others moved it since.
    if links.is_empty() {
        unlinks.remove(&intent.target_container_id);
    }
    let chosen_roles = capture_destination_roles(storage, &links)?;
    match leave_foreign_document_before_move(exec, storage, rng, client, held, intent, now_iso) {
        Ok(false) => {}
        Ok(true) => return Ok(true),
        Err(e) => return settle_or_propagate_placement_error(exec, storage, intent, e, now_iso),
    }
    if is_cancelled(intent) {
        return settle_cancelled_placement(exec, storage, client, held, intent, now_iso);
    }

    let mut latest_linked: Option<Vec<String>> = None;
    for cid in &links {
        if let Err(err) = check_captured_destination_role(storage, &chosen_roles, cid) {
            return settle_or_propagate_placement_error(exec, storage, intent, err, now_iso);
        }
        match mutate_document_link_set(
            exec,
            storage,
            client,
            crypto,
            rng,
            held,
            &intent.subject_id,
            cid,
            DocumentLinkSetOp::Link,
            now_iso,
        ) {
            Ok(out) => latest_linked = Some(out.linked_container_ids),
            Err(err) => {
                return settle_or_propagate_placement_error(exec, storage, intent, err, now_iso);
            }
        }
    }
    if intent.replace_linked_containers
        && let Some(ref current) = latest_linked
    {
        unlinks.extend(current.iter().filter(|cid| !links.contains(cid)).cloned());
    }
    for cid in unlinks.difference(&links) {
        if let Err(err) = mutate_document_link_set(
            exec,
            storage,
            client,
            crypto,
            rng,
            held,
            &intent.subject_id,
            cid,
            DocumentLinkSetOp::Unlink,
            now_iso,
        ) {
            return settle_or_propagate_placement_error(exec, storage, intent, err, now_iso);
        }
    }

    let settled = run_in_savepoint(storage, "settle_document_placement", |tx| {
        let deleted = delete_local_intent_cas(
            tx,
            LocalIntentLane::DocumentPlacement,
            &intent.subject_id,
            &intent.id,
            &intent.updated_at,
        )?;
        if deleted {
            let _ = recompute_documents_effective_access_for_server_ids(tx, &[&intent.subject_id])?;
        }
        Ok(deleted)
    })?;
    Ok(settled)
}

pub(in crate::sync) fn settle_or_propagate_placement_error<S: StoragePort + ?Sized>(
    exec: &DefaultSyncLaneExecutor,
    storage: &mut S,
    intent: &LocalIntentRecord,
    err: SyncError,
    now_iso: &str,
) -> Result<bool, SyncError> {
    let parked = match &err {
        SyncError::HeldByPlace => return Ok(false),
        SyncError::ContainerAuthorAccess(_) => {
            Some((LocalIntentSyncStatus::Denied, "write_access_denied"))
        }
        _ => classify_parkable_move_error(&err, "write_access_denied"),
    };
    let Some((status, code)) = parked else {
        return Err(err);
    };
    let msg = err.to_string();
    let cancelled = is_cancelled(intent);
    // Reconcile local placement from the verified server head held by this
    // replay turn inside the same CAS savepoint as parking, so a stale refusal
    // whose intent was superseded mid-flight never overwrites a newer local move.
    // The head is the one from the start of the turn. If another operation has
    // verified a newer one since, a listing has the note read again instead.
    let head = exec.get_verified_doc_projection_for_reconcile(&intent.subject_id);
    let head = head.filter(|head| {
        let (folders, _, _) = extract_adopted_manifest_meta(head, "");
        !cancelled && folders.iter().any(|folder| !folder.is_empty())
    });
    let head = match head {
        Some(head) if document_manifest_is_current(storage, head)? => Some(head),
        _ => None,
    };
    let app_kind = exec.default_app_kind.as_str();
    run_in_savepoint(storage, "park_document_placement", |tx| {
        let already_refuted = matches!(&err, SyncError::FolderRoleRefuted)
            && get_local_intent(tx, LocalIntentLane::DocumentPlacement, &intent.subject_id)?
                .is_some_and(|cur| {
                    cur.id == intent.id && cur.failure_code.as_deref() == Some(code)
                });
        let parked = already_refuted
            || record_local_intent_error_cas(
                tx,
                &RecordIntentErrorCas {
                    lane: LocalIntentLane::DocumentPlacement,
                    subject_id: &intent.subject_id,
                    expected_id: &intent.id,
                    expected_updated_at: &intent.updated_at,
                    sync_status: status,
                    failure_code: Some(code),
                    last_error: &msg,
                    hold: None,
                    now_iso,
                },
            )?;
        if parked && !cancelled {
            if let Some(head) = head {
                let local_id = match intent.local_id.as_deref() {
                    Some(lid) if !lid.is_empty() => lid.to_owned(),
                    _ => find_document_by_server_id(tx, app_kind, &intent.subject_id)?
                        .map_or_else(String::new, |doc| doc.local_id),
                };
                store_links_of_head(tx, &local_id, &intent.subject_id, head, now_iso)?;
                let subject = &intent.subject_id;
                let head = VerifiedDocumentHeadRef::from_verified(head);
                let _ = decide_places_by_head(tx, &local_id, subject, head, now_iso)?;
            } else if !already_refuted {
                request_revalidation_for_unreconciled_parked_move(tx, intent, now_iso)?;
            }
        }
        Ok(())
    })?;
    Ok(false)
}
