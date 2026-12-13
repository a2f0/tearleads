//! Document link-set mutations (`POST /documents/{id}/link` and
//! `POST /documents/{id}/unlink`) over verified container/document projections.

use std::collections::BTreeSet;

use serde_json::{Value, json};
use tearleads_client::ports::{BulkCryptoPort, ClockPort, HttpPort, RngPort, StoragePort};
use tearleads_core::canonical::compare_canonical_strings;

use super::SyncError;
use super::document_link_set_bundle::{LinkSetBundleSpec, build_link_set_content_key_bundle};
pub use super::document_link_set_helpers::replay_document_placement_intent;
use super::document_link_set_helpers::{
    authorizing_path_refs_for_link_set, container_path_refs, persist_link_set_local_ack,
    prepare_blob_rewraps, target_wrap_from_container_projection,
};
use super::document_stale_heal_seal::{extract_doc_org_id, repair_and_refresh_document_projection};
use super::document_stale_heal_support::{
    VerifiedDocWrapTarget, collect_document_container_keks, req_field,
    resolve_verified_wrap_targets,
};
use super::document_write::random_uuid_v4;
use super::executor::DefaultSyncLaneExecutor;
use super::executor_trust::{
    fetch_and_verify_container_projection, fetch_and_verify_document_projection,
};
use super::http::SyncHttpClient;
use super::mutations::author::{
    AccessEventSignInput, derive_document_link_set_manifest_from_state, sign_access_event,
};
use super::mutations::wraps::unwrap_container_kek_path_for_mutation;
use super::projections_citations::HeldProjectionCitations;
use super::validate_path_segment;

const MAX_LINK_SET_ATTEMPTS: usize = 3;

/// Operation kind for [`mutate_document_link_set`].
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum DocumentLinkSetOp {
    /// `POST /documents/{id}/link` (`document.link`).
    Link,
    /// `POST /documents/{id}/unlink` (`document.unlink`).
    Unlink,
}

/// Result of a single link/unlink server mutation.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DocumentLinkSetOutcome {
    /// Document id.
    pub document_id: String,
    /// Resulting linked container ids on the server.
    pub linked_container_ids: Vec<String>,
    /// Resulting document manifest hash.
    pub manifest_hash: String,
    /// Resulting content-key epoch.
    pub content_key_epoch: u32,
    /// Whether an HTTP mutation was submitted (`false` if already idempotently satisfied).
    pub mutated: bool,
}

struct ParsedDocLinkState<'a> {
    doc_state: &'a Value,
    prev_manifest_hash: &'a str,
    prev_epoch_u64: u64,
    org_id: String,
    current_linked: Vec<String>,
    bundle: &'a Value,
    current_ck_epoch: u32,
    current_commitment: &'a str,
}

fn parse_doc_link_state(doc_proj: &Value) -> Result<ParsedDocLinkState<'_>, SyncError> {
    let doc_manifest = doc_proj
        .get("documentManifest")
        .ok_or_else(|| SyncError::Protocol("doc projection missing documentManifest".to_owned()))?;
    let doc_state = doc_manifest
        .get("state")
        .ok_or_else(|| SyncError::Protocol("documentManifest missing state".to_owned()))?;
    let prev_manifest_hash = req_field(doc_manifest, "manifestHash", "documentManifest")?;
    let prev_epoch_u64 = doc_state
        .get("epoch")
        .and_then(Value::as_u64)
        .filter(|&e| e >= 1)
        .ok_or_else(|| SyncError::Protocol("documentManifest missing positive epoch".to_owned()))?;
    let org_id = extract_doc_org_id(doc_proj)?;
    let current_linked: Vec<String> = doc_state
        .get("linkedContainerIds")
        .and_then(Value::as_array)
        .map(|a| {
            a.iter()
                .filter_map(Value::as_str)
                .map(str::to_owned)
                .collect()
        })
        .unwrap_or_default();
    let bundle = doc_proj
        .get("contentKeyBundle")
        .ok_or_else(|| SyncError::Protocol("doc projection missing contentKeyBundle".to_owned()))?;
    let current_ck_epoch = u32::try_from(
        bundle
            .get("contentKeyEpoch")
            .and_then(Value::as_u64)
            .filter(|&e| e >= 1)
            .ok_or_else(|| SyncError::Protocol("contentKeyBundle missing epoch".to_owned()))?,
    )
    .map_err(|_| SyncError::Protocol("contentKeyEpoch exceeds u32".to_owned()))?;
    let current_commitment = req_field(bundle, "contentKeyCommitment", "contentKeyBundle")?;
    Ok(ParsedDocLinkState {
        doc_state,
        prev_manifest_hash,
        prev_epoch_u64,
        org_id,
        current_linked,
        bundle,
        current_ck_epoch,
        current_commitment,
    })
}

fn check_idempotent_link_set<S: StoragePort + ?Sized>(
    storage: &mut S,
    document_id: &str,
    target_container_id: &str,
    op: DocumentLinkSetOp,
    parsed: &ParsedDocLinkState<'_>,
    now_iso: &str,
) -> Result<Option<DocumentLinkSetOutcome>, SyncError> {
    let already_linked = parsed
        .current_linked
        .iter()
        .any(|c| c == target_container_id);
    match op {
        DocumentLinkSetOp::Link if already_linked => {
            persist_link_set_local_ack(
                storage,
                "documents",
                document_id,
                &parsed.current_linked,
                parsed.prev_manifest_hash,
                parsed.current_ck_epoch,
                now_iso,
            )?;
            Ok(Some(DocumentLinkSetOutcome {
                document_id: document_id.to_owned(),
                linked_container_ids: parsed.current_linked.clone(),
                manifest_hash: parsed.prev_manifest_hash.to_owned(),
                content_key_epoch: parsed.current_ck_epoch,
                mutated: false,
            }))
        }
        DocumentLinkSetOp::Unlink if !already_linked => {
            persist_link_set_local_ack(
                storage,
                "documents",
                document_id,
                &parsed.current_linked,
                parsed.prev_manifest_hash,
                parsed.current_ck_epoch,
                now_iso,
            )?;
            Ok(Some(DocumentLinkSetOutcome {
                document_id: document_id.to_owned(),
                linked_container_ids: parsed.current_linked.clone(),
                manifest_hash: parsed.prev_manifest_hash.to_owned(),
                content_key_epoch: parsed.current_ck_epoch,
                mutated: false,
            }))
        }
        DocumentLinkSetOp::Unlink if parsed.current_linked.len() <= 1 => {
            Err(SyncError::Protocol(format!(
                "cannot unlink last remaining container {target_container_id} from document {document_id}"
            )))
        }
        _ => Ok(None),
    }
}

struct PreparedLinkSetSubmission {
    req_body: Value,
    next_linked_ids: Vec<String>,
    next_manifest_hash: String,
    final_ck_epoch: u32,
}

#[allow(clippy::too_many_arguments)]
fn sign_link_set_event<R: RngPort + ?Sized>(
    exec: &DefaultSyncLaneExecutor,
    rng: &mut R,
    document_id: &str,
    op: DocumentLinkSetOp,
    parsed: &ParsedDocLinkState<'_>,
    target_wrap: &VerifiedDocWrapTarget,
    target_path_refs: &[Value],
    auth_hashes: &[String],
    blob_rewraps: &[Value],
    next_linked_ids: &[String],
    now_iso: &str,
) -> Result<(Value, Value, String), SyncError> {
    let event_type = match op {
        DocumentLinkSetOp::Link => "document.link",
        DocumentLinkSetOp::Unlink => "document.unlink",
    };
    let mut dep_hashes: BTreeSet<String> = auth_hashes.iter().cloned().collect();
    for r in target_path_refs {
        if let Some(mh) = r.get("manifestHash").and_then(Value::as_str) {
            dep_hashes.insert(mh.to_owned());
        }
    }
    let dep_hash_vec: Vec<String> = dep_hashes.into_iter().collect();
    let body = json!({
        "blobRewraps": blob_rewraps,
        "eventType": event_type,
        "containerId": target_wrap.id,
        "containerManifestHash": target_wrap.manifest_hash,
    });
    let event_id = random_uuid_v4(rng)?;
    let signed = sign_access_event(
        rng,
        &AccessEventSignInput {
            object_kind: "document",
            object_id: document_id,
            organization_id: &parsed.org_id,
            event_type,
            previous_manifest_hash: Some(parsed.prev_manifest_hash),
            dependency_manifest_hashes: &dep_hash_vec,
            body: &body,
            event_id: &event_id,
            signed_at: now_iso,
        },
        exec.author(),
    )?;
    let next_manifest_state = json!({
        "version": 1,
        "documentId": document_id,
        "organizationId": parsed.org_id,
        "epoch": parsed.prev_epoch_u64.saturating_add(1),
        "previousManifestHash": parsed.prev_manifest_hash,
        "eventHash": signed.event_hash,
        "linkedContainerIds": next_linked_ids,
    });
    let next_manifest_hash =
        derive_document_link_set_manifest_from_state(&next_manifest_state)?.manifest_hash;
    Ok((body, signed.event, next_manifest_hash))
}

#[allow(clippy::too_many_arguments)]
fn prepare_link_set_submission<H, K, C, R>(
    exec: &DefaultSyncLaneExecutor,
    client: &mut SyncHttpClient<'_, H, K>,
    crypto: &C,
    rng: &mut R,
    document_id: &str,
    target_container_id: &str,
    op: DocumentLinkSetOp,
    doc_proj: &Value,
    target_proj: &Value,
    parsed: &ParsedDocLinkState<'_>,
    now_iso: &str,
) -> Result<PreparedLinkSetSubmission, SyncError>
where
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
    C: BulkCryptoPort + ?Sized,
    R: RngPort + ?Sized,
{
    let target_wrap = target_wrap_from_container_projection(target_proj)?;
    let target_path_refs = container_path_refs(target_proj)?;
    let kek_targets = doc_proj.get("documentKekTargets").ok_or_else(|| {
        SyncError::Protocol("doc projection missing documentKekTargets".to_owned())
    })?;
    let mut next_targets: Vec<VerifiedDocWrapTarget> =
        resolve_verified_wrap_targets(doc_proj, parsed.doc_state, kek_targets)?;
    match op {
        DocumentLinkSetOp::Link => next_targets.push(target_wrap.clone()),
        DocumentLinkSetOp::Unlink => next_targets.retain(|t| t.id != target_container_id),
    }
    tearleads_core::canonical::sort_stable_by(&mut next_targets, |a, b| {
        compare_canonical_strings(&a.id, &b.id)
    });
    let next_linked_ids: Vec<String> = next_targets.iter().map(|t| t.id.clone()).collect();

    let mut collected_keks = collect_document_container_keks(
        crypto,
        doc_proj,
        exec.caller_keys(),
        exec.known_container_keks(),
    )?;
    if let Ok(target_keks) = unwrap_container_kek_path_for_mutation(
        crypto,
        target_proj,
        exec.caller_keys(),
        exec.known_container_keks(),
    ) {
        collected_keks.extend(target_keks);
    }
    let blob_rewraps =
        prepare_blob_rewraps(client, rng, document_id, &next_targets, &collected_keks)?;
    let (auth_path_refs, auth_hashes) =
        authorizing_path_refs_for_link_set(doc_proj, op, target_container_id)?;
    let (body, signed_event, next_manifest_hash) = sign_link_set_event(
        exec,
        rng,
        document_id,
        op,
        parsed,
        &target_wrap,
        &target_path_refs,
        &auth_hashes,
        &blob_rewraps,
        &next_linked_ids,
        now_iso,
    )?;
    let (request_bundle, final_ck_epoch) = build_link_set_content_key_bundle(
        client,
        crypto,
        rng,
        LinkSetBundleSpec {
            document_id,
            org_id: &parsed.org_id,
            op,
            doc_proj,
            bundle: parsed.bundle,
            current_ck_epoch: parsed.current_ck_epoch,
            current_commitment: parsed.current_commitment,
            next_manifest_hash: &next_manifest_hash,
            next_targets: &next_targets,
            collected_keks: &collected_keks,
            auth_hashes,
            author: exec.author(),
            now_iso,
        },
    )?;
    let req_body = json!({
        "authorizingContainerPathRefs": auth_path_refs,
        "body": body,
        "contentKeyBundle": request_bundle,
        "event": signed_event,
        "expectedManifestHash": next_manifest_hash,
        "targetContainerPathRefs": target_path_refs,
    });
    Ok(PreparedLinkSetSubmission {
        req_body,
        next_linked_ids,
        next_manifest_hash,
        final_ck_epoch,
    })
}

/// Executes one verified `POST /documents/{id}/link` or `/unlink` server
/// mutation, repairing stale container KEK paths if needed, rotating the
/// document DEK on unlink or stale bundle, and rewrapping active attachments.
///
/// # Errors
/// Returns [`SyncError`] on HTTP refusal, verification failure, crypto error, or SQLite error.
#[allow(clippy::too_many_arguments)]
pub fn mutate_document_link_set<S, H, K, C, R>(
    exec: &mut DefaultSyncLaneExecutor,
    storage: &mut S,
    client: &mut SyncHttpClient<'_, H, K>,
    crypto: &C,
    rng: &mut R,
    held: &mut HeldProjectionCitations,
    document_id: &str,
    target_container_id: &str,
    op: DocumentLinkSetOp,
    now_iso: &str,
) -> Result<DocumentLinkSetOutcome, SyncError>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
    C: BulkCryptoPort + ?Sized,
    R: RngPort + ?Sized,
{
    validate_path_segment(document_id, "documentId")?;
    validate_path_segment(target_container_id, "targetContainerId")?;
    let path = match op {
        DocumentLinkSetOp::Link => format!("/documents/{document_id}/link"),
        DocumentLinkSetOp::Unlink => format!("/documents/{document_id}/unlink"),
    };
    let mut attempt = 0_usize;
    loop {
        attempt += 1;
        let doc_proj_raw = fetch_and_verify_document_projection(
            exec,
            storage,
            client,
            held,
            document_id,
            now_iso,
        )?;
        let mut repaired = Vec::new();
        let doc_proj = {
            let (ctx, known_keks) = exec.split_mutation_context_mut(now_iso);
            repair_and_refresh_document_projection(
                storage,
                client,
                crypto,
                rng,
                held,
                document_id,
                doc_proj_raw,
                &ctx,
                known_keks,
                &mut repaired,
            )?
        };
        let parsed = parse_doc_link_state(&doc_proj)?;
        if let Some(idempotent) = check_idempotent_link_set(
            storage,
            document_id,
            target_container_id,
            op,
            &parsed,
            now_iso,
        )? {
            return Ok(idempotent);
        }
        let target_proj = fetch_and_verify_container_projection(
            exec,
            storage,
            client,
            held,
            target_container_id,
            now_iso,
        )?;
        let sub = prepare_link_set_submission(
            exec,
            client,
            crypto,
            rng,
            document_id,
            target_container_id,
            op,
            &doc_proj,
            &target_proj,
            &parsed,
            now_iso,
        )?;
        match client.post_json(&path, Some(&sub.req_body), true) {
            Ok(_) => {
                persist_link_set_local_ack(
                    storage,
                    "documents",
                    document_id,
                    &sub.next_linked_ids,
                    &sub.next_manifest_hash,
                    sub.final_ck_epoch,
                    now_iso,
                )?;
                return Ok(DocumentLinkSetOutcome {
                    document_id: document_id.to_owned(),
                    linked_container_ids: sub.next_linked_ids,
                    manifest_hash: sub.next_manifest_hash,
                    content_key_epoch: sub.final_ck_epoch,
                    mutated: true,
                });
            }
            Err(SyncError::HttpStatus { status: 409, .. }) if attempt < MAX_LINK_SET_ATTEMPTS => {}
            Err(err) => return Err(err),
        }
    }
}
