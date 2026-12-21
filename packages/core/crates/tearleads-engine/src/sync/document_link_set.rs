//! Document link-set mutations (`POST /documents/{id}/link` and
//! `POST /documents/{id}/unlink`) over verified container/document projections.

use serde_json::{Value, json};
use tearleads_client::ports::{BulkCryptoPort, ClockPort, HttpPort, RngPort, StoragePort};
use tearleads_core::canonical::compare_canonical_strings;

#[path = "document_link_set_attachments.rs"]
pub(super) mod attachments;

use self::attachments::LinkedAttachments;
use super::SyncError;
use super::document_link_set_authority::{Evidence, assert_link_set_author_access};
use super::document_link_set_bundle::{
    DocumentLinkSetChange, LinkSetBundleSpec, ParsedDocLinkState,
    build_link_set_content_key_bundle, build_updated_doc_projection, collect_keks_for_link_set,
    parse_doc_link_state,
};
pub use super::document_link_set_helpers::replay_document_placement_intent;
use super::document_link_set_helpers::{
    authorizing_path_refs_for_link_set, container_path_refs, persist_link_set_local_ack,
    prepare_blob_rewraps, target_wrap_from_container_projection,
};
use super::document_link_set_load::{load_current_document, load_target_container_projection};
use super::document_stale_heal_support::{VerifiedDocWrapTarget, resolve_verified_wrap_targets};
use super::document_write::random_uuid_v4;
use super::executor::DefaultSyncLaneExecutor;
use super::folder_key_currency::assert_linked_folder_keys_current;
use super::http::SyncHttpClient;
use super::manifest_epoch::ManifestEpoch;
use super::mutations::author::{
    AccessEventSignInput, derive_document_link_set_manifest_from_state, sign_access_event,
};
use super::mutations::stale_document_folders::StaleDocumentFolders;
use super::projections_citations::HeldProjectionCitations;
use super::step_recipient_refresh::MutationPorts;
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

fn unchanged_link_set(
    document_id: &str,
    parsed: &ParsedDocLinkState<'_>,
) -> DocumentLinkSetOutcome {
    DocumentLinkSetOutcome {
        document_id: document_id.to_owned(),
        linked_container_ids: parsed.current_linked.clone(),
        manifest_hash: parsed.prev_manifest_hash.to_owned(),
        content_key_epoch: parsed.current_ck_epoch,
        mutated: false,
    }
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
                ManifestEpoch::of_state(parsed.doc_state)?,
                now_iso,
            )?;
            Ok(Some(unchanged_link_set(document_id, parsed)))
        }
        DocumentLinkSetOp::Unlink if !already_linked => {
            persist_link_set_local_ack(
                storage,
                "documents",
                document_id,
                &parsed.current_linked,
                parsed.prev_manifest_hash,
                ManifestEpoch::of_state(parsed.doc_state)?,
                now_iso,
            )?;
            Ok(Some(unchanged_link_set(document_id, parsed)))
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
    primed_projection: Value,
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
) -> Result<(Value, Value, String, Value), SyncError> {
    let event_type = match op {
        DocumentLinkSetOp::Link => "document.link",
        DocumentLinkSetOp::Unlink => "document.unlink",
    };
    let mut dep_hashes = tearleads_core::canonical::collect_btree_set(auth_hashes.iter().cloned());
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
    let derived = derive_document_link_set_manifest_from_state(&next_manifest_state)?;
    let next_manifest_bundle = json!({
        "event": {
            "body": body,
            "event": signed.event,
            "eventHash": signed.event_hash,
        },
        "manifest": derived.manifest,
        "manifestHash": derived.manifest_hash,
        "state": derived.state,
    });
    Ok((
        body,
        signed.event,
        derived.manifest_hash,
        next_manifest_bundle,
    ))
}

#[allow(clippy::too_many_arguments)]
fn prepare_link_set_submission<S, H, K, C, R>(
    ports: &mut MutationPorts<'_, '_, S, H, K, C, R>,
    document_id: &str,
    target_container_id: &str,
    op: DocumentLinkSetOp,
    doc_proj: &Value,
    target_proj: &Value,
    parsed: &ParsedDocLinkState<'_>,
    attachments: &mut LinkedAttachments,
    ask_again: bool,
    now_iso: &str,
) -> Result<PreparedLinkSetSubmission, SyncError>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
    C: BulkCryptoPort + ?Sized,
    R: RngPort + ?Sized,
{
    // Loading or renewing `target_proj` may warm a newer group key, or the
    // server may have returned a stale linked folder after repair.
    let stale = StaleDocumentFolders::of(ports.storage, doc_proj, ports.exec.group_policies())?;
    assert_linked_folder_keys_current(doc_proj, stale)?;
    attachments.read(
        ports,
        document_id,
        &parsed.org_id,
        doc_proj,
        ask_again,
        now_iso,
    )?;
    let target_wrap = target_wrap_from_container_projection(target_proj)?;
    let target_path_refs = container_path_refs(target_proj)?;
    let kek_targets = doc_proj
        .get("documentKekTargets")
        .ok_or_else(|| SyncError::protocol("doc projection missing documentKekTargets"))?;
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
    let mut collected_keks =
        collect_keks_for_link_set(ports.exec, ports.crypto, doc_proj, target_proj)?;
    let blob_rewraps = prepare_blob_rewraps(
        ports.client,
        ports.crypto,
        ports.rng,
        ports.exec.caller_keys(),
        doc_proj,
        document_id,
        &parsed.org_id,
        &next_targets,
        &mut collected_keks,
        attachments,
    )?;
    let (auth_path_refs, auth_hashes) =
        authorizing_path_refs_for_link_set(doc_proj, op, target_container_id)?;
    let (body, signed_event, next_manifest_hash, next_manifest_bundle) = sign_link_set_event(
        ports.exec,
        ports.rng,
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
        ports.client,
        ports.crypto,
        ports.rng,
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
            author: ports.exec.author(),
            now_iso,
        },
    )?;
    let primed_projection = build_updated_doc_projection(
        document_id,
        target_container_id,
        op,
        doc_proj,
        target_proj,
        &next_manifest_bundle,
        &next_manifest_hash,
        &next_targets,
        &request_bundle,
    );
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
        primed_projection,
    })
}

fn commit_link_set_success<S: StoragePort + ?Sized>(
    exec: &mut DefaultSyncLaneExecutor,
    storage: &mut S,
    document_id: &str,
    sub: PreparedLinkSetSubmission,
    now_iso: &str,
) -> Result<DocumentLinkSetOutcome, SyncError> {
    persist_link_set_local_ack(
        storage,
        "documents",
        document_id,
        &sub.next_linked_ids,
        &sub.next_manifest_hash,
        ManifestEpoch::of_projection(&sub.primed_projection)?,
        now_iso,
    )?;
    exec.prime_verified_doc_projection(document_id.to_owned(), sub.primed_projection);
    Ok(DocumentLinkSetOutcome {
        document_id: document_id.to_owned(),
        linked_container_ids: sub.next_linked_ids,
        manifest_hash: sub.next_manifest_hash,
        content_key_epoch: sub.final_ck_epoch,
        mutated: true,
    })
}

/// Executes one verified `POST /documents/{id}/link` or `/unlink` server
/// mutation, repairing stale container KEK paths if needed, rotating the
/// document DEK on unlink or stale bundle, and rewrapping active attachments.
///
/// Signs nothing, and reports the current links, if `change` is not wanted for
/// the head it would sign for, which may be newer than the caller's.
///
/// # Errors
/// Returns [`SyncError`] on HTTP refusal, verification failure, crypto error, or SQLite error.
#[allow(clippy::too_many_arguments)]
pub fn mutate_document_link_set<'w, S, H, K, C, R>(
    exec: &mut DefaultSyncLaneExecutor,
    storage: &mut S,
    client: &mut SyncHttpClient<'_, H, K>,
    crypto: &C,
    rng: &mut R,
    held: &mut HeldProjectionCitations,
    document_id: &str,
    target_container_id: &str,
    change: impl Into<DocumentLinkSetChange<'w, S>>,
    now_iso: &str,
) -> Result<DocumentLinkSetOutcome, SyncError>
where
    S: StoragePort + ?Sized + 'w,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
    C: BulkCryptoPort + ?Sized,
    R: RngPort + ?Sized,
{
    validate_path_segment(document_id, "documentId")?;
    validate_path_segment(target_container_id, "targetContainerId")?;
    let change = change.into();
    let op = change.op;
    let path = format!("/documents/{document_id}/{}", op.route());
    let mut conflicts = 0_usize;
    let mut evidence = Evidence::Cached;
    let mut attachments = LinkedAttachments::default();
    loop {
        let may_use_cache = evidence == Evidence::Cached;
        let checked = evidence.held(exec, document_id, target_container_id);
        let doc_proj = load_current_document(
            exec,
            storage,
            client,
            crypto,
            rng,
            held,
            document_id,
            may_use_cache,
            now_iso,
        )?;
        let parsed = parse_doc_link_state(&doc_proj)?;
        if !change.is_wanted_for(storage, client.requests_sent(), &doc_proj)? {
            return Ok(unchanged_link_set(document_id, &parsed));
        }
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
        let target_proj = load_target_container_projection(
            exec,
            storage,
            client,
            held,
            target_container_id,
            may_use_cache,
            now_iso,
        )?;
        let mut ports = MutationPorts {
            exec: &mut *exec,
            storage: &mut *storage,
            client: &mut *client,
            crypto,
            rng: &mut *rng,
            held: &mut *held,
        };
        match assert_link_set_author_access(ports.exec, op, &doc_proj, &target_proj, &parsed) {
            Err(denied @ SyncError::ContainerAuthorAccess(_)) => {
                let folders = [&doc_proj, &target_proj];
                let next = checked.next(&mut ports, folders, &parsed.org_id, now_iso)?;
                evidence = next.ok_or(denied)?;
                exec.remove_verified_doc_projection(document_id);
                exec.remove_verified_container_projection(target_container_id);
                continue;
            }
            access => access?,
        }
        let target_proj = match op {
            // Nothing is encrypted for the folder that the document leaves.
            DocumentLinkSetOp::Unlink => target_proj,
            DocumentLinkSetOp::Link => ports.folder_for_wrapping(target_proj, now_iso)?,
        };
        let sub = prepare_link_set_submission(
            &mut ports,
            document_id,
            target_container_id,
            op,
            &doc_proj,
            &target_proj,
            &parsed,
            &mut attachments,
            !may_use_cache,
            now_iso,
        )?;
        // Signing took reads, and the user goes on working meanwhile.
        if !change.is_wanted_for(storage, client.requests_sent(), &doc_proj)? {
            return Ok(unchanged_link_set(document_id, &parsed));
        }
        match client.post_json(&path, Some(&sub.req_body), true) {
            Ok(_) => {
                return commit_link_set_success(exec, storage, document_id, sub, now_iso);
            }
            Err(SyncError::HttpStatus { status: 409, .. })
                if conflicts + 1 < MAX_LINK_SET_ATTEMPTS =>
            {
                conflicts += 1;
                evidence = evidence.max(Evidence::Served);
                exec.remove_verified_doc_projection(document_id);
                exec.remove_verified_container_projection(target_container_id);
            }
            Err(err) => return Err(err),
        }
    }
}
