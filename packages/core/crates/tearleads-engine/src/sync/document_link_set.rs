//! Document link-set mutations (`POST /documents/{id}/link` and
//! `POST /documents/{id}/unlink`) over verified container/document projections.

use serde_json::Value;
use tearleads_client::ports::{BulkCryptoPort, ClockPort, HttpPort, RngPort, StoragePort};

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
    persist_link_set_local_ack, prepare_blob_rewraps, target_wrap_from_container_projection,
};
use super::document_link_set_load::{
    authorizing_path_refs_for_link_set, check_idempotent_link_set, container_path_refs,
    evict_link_set_projections, load_current_document, load_target_container_projection,
    read_link_target_role, resolve_next_link_targets, unchanged_link_set,
};
use super::document_stale_heal_support::VerifiedDocWrapTarget;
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
use super::recipient_checkpoints::Recipient;
use super::refuted_roles::ensure_destination_role_unchanged;
use super::step_projection_checkpoints::document_projection_is_current;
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
    let mut dep_hashes =
        tearleads_core::canonical::StringSet::from_iter(auth_hashes.iter().cloned());
    for r in target_path_refs {
        if let Some(mh) = r.get("manifestHash").and_then(Value::as_str) {
            dep_hashes.insert(mh.to_owned());
        }
    }
    let dep_hash_vec: Vec<String> = dep_hashes.into_iter().collect();
    let body = crate::json_obj! {
        "blobRewraps": blob_rewraps,
        "eventType": event_type,
        "containerId": &target_wrap.id,
        "containerManifestHash": &target_wrap.manifest_hash,
    };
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
    let next_manifest_state = crate::json_obj! {
        "version": 1,
        "documentId": document_id,
        "organizationId": &parsed.org_id,
        "epoch": parsed.prev_epoch_u64.saturating_add(1),
        "previousManifestHash": parsed.prev_manifest_hash,
        "eventHash": &signed.event_hash,
        "linkedContainerIds": next_linked_ids,
    };
    let derived = derive_document_link_set_manifest_from_state(&next_manifest_state)?;
    let next_manifest_bundle = crate::json_obj! {
        "event": crate::json_obj! {
            "body": &body,
            "event": &signed.event,
            "eventHash": &signed.event_hash,
        },
        "manifest": derived.manifest,
        "manifestHash": &derived.manifest_hash,
        "state": derived.state,
    };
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
    target_proj: Value,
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
    let target_proj = if op == DocumentLinkSetOp::Unlink {
        // Nothing is encrypted for the folder that the document leaves.
        target_proj
    } else {
        ports.folder_for_moved_note(document_id, target_proj, now_iso)?
    };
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
    let target_wrap = target_wrap_from_container_projection(&target_proj)?;
    let target_path_refs = container_path_refs(&target_proj)?;
    let (next_targets, next_linked_ids) = resolve_next_link_targets(
        doc_proj,
        parsed.doc_state,
        op,
        target_container_id,
        &target_wrap,
    )?;
    let mut collected_keks =
        collect_keks_for_link_set(ports.exec, ports.crypto, doc_proj, &target_proj)?;
    let blob_rewraps = prepare_blob_rewraps(
        ports.client,
        ports.crypto,
        ports.rng,
        ports.exec.caller_keys(),
        doc_proj,
        document_id,
        &parsed.org_id,
        &parsed.current_linked,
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
        &target_proj,
        &next_manifest_bundle,
        &next_manifest_hash,
        &next_targets,
        &request_bundle,
    );
    let req_body = crate::json_obj! {
        "authorizingContainerPathRefs": auth_path_refs,
        "body": body,
        "contentKeyBundle": request_bundle,
        "event": signed_event,
        "expectedManifestHash": &next_manifest_hash,
        "targetContainerPathRefs": target_path_refs,
    };
    Ok(PreparedLinkSetSubmission {
        req_body,
        next_linked_ids,
        next_manifest_hash,
        final_ck_epoch,
        primed_projection,
    })
}

fn post_and_commit_link_set<S, H, K, C, R>(
    ports: &mut MutationPorts<'_, '_, S, H, K, C, R>,
    path: &str,
    document_id: &str,
    sub: PreparedLinkSetSubmission,
    can_retry_conflict: bool,
    now_iso: &str,
) -> Result<Option<DocumentLinkSetOutcome>, SyncError>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
    C: BulkCryptoPort + ?Sized,
    R: RngPort + ?Sized,
{
    match ports.client.post_json(path, Some(&sub.req_body), true) {
        Ok(_) => {
            persist_link_set_local_ack(
                ports.storage,
                "documents",
                document_id,
                &sub.next_linked_ids,
                &sub.next_manifest_hash,
                ManifestEpoch::of_projection(&sub.primed_projection)?,
                now_iso,
            )?;
            ports
                .exec
                .prime_verified_doc_projection(document_id.to_owned(), sub.primed_projection);
            Ok(Some(DocumentLinkSetOutcome {
                document_id: document_id.to_owned(),
                linked_container_ids: sub.next_linked_ids,
                manifest_hash: sub.next_manifest_hash,
                content_key_epoch: sub.final_ck_epoch,
                mutated: true,
            }))
        }
        Err(SyncError::HttpStatus { status: 409, .. }) if can_retry_conflict => Ok(None),
        Err(err) => Err(err),
    }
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
    let mut ports = MutationPorts {
        exec,
        storage,
        client,
        crypto,
        rng,
        held,
    };
    let change = change.into();
    mutate_document_link_set_inner(
        &mut ports,
        document_id,
        target_container_id,
        &change,
        now_iso,
    )
}

#[inline(never)]
fn mutate_document_link_set_inner<'w, S, H, K, C, R>(
    ports: &mut MutationPorts<'_, '_, S, H, K, C, R>,
    document_id: &str,
    target_container_id: &str,
    change: &DocumentLinkSetChange<'w, S>,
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
    let op = change.op;
    let path = format!("/documents/{document_id}/{}", op.route());
    let mut conflicts = 0_usize;
    let mut evidence = Evidence::Cached;
    let mut attachments = LinkedAttachments::default();
    let chosen_role = read_link_target_role(ports.storage, op, target_container_id)?;
    loop {
        let may_use_cache = evidence == Evidence::Cached;
        let checked = evidence.held(ports.exec, document_id, target_container_id);
        let (doc_proj, doc_from_cache) =
            load_current_document(ports, document_id, may_use_cache, now_iso)?;
        ensure_destination_role_unchanged(
            ports.storage,
            target_container_id,
            chosen_role.as_deref(),
        )?;
        let parsed = parse_doc_link_state(&doc_proj)?;
        if !change.is_wanted_for(ports.storage, ports.client.requests_sent(), &doc_proj)? {
            return Ok(unchanged_link_set(document_id, &parsed));
        }
        if let Some(idempotent) = check_idempotent_link_set(
            ports.storage,
            document_id,
            target_container_id,
            op,
            &parsed,
            now_iso,
        )? {
            return Ok(idempotent);
        }
        let (target_proj, target_from_cache) = load_target_container_projection(
            ports,
            target_container_id,
            op,
            chosen_role.as_deref(),
            may_use_cache,
            now_iso,
        )?;
        match assert_link_set_author_access(ports.exec, op, &doc_proj, &target_proj, &parsed) {
            Err(denied @ SyncError::ContainerAuthorAccess(_)) => {
                let folders = [&doc_proj, &target_proj];
                let next = checked.next(ports, folders, &parsed.org_id, now_iso)?;
                evidence = next.ok_or(denied)?;
                evict_link_set_projections(ports.exec, document_id, target_container_id);
                continue;
            }
            access => access?,
        }
        if target_from_cache
            && op != DocumentLinkSetOp::Unlink
            && ports.would_wait_for_moved_note(document_id, &target_proj)?
        {
            evidence = evidence.max(Evidence::Served);
            evict_link_set_projections(ports.exec, document_id, target_container_id);
            continue;
        }
        let sub = match prepare_link_set_submission(
            ports,
            document_id,
            target_container_id,
            op,
            &doc_proj,
            target_proj,
            &parsed,
            &mut attachments,
            !may_use_cache,
            now_iso,
        ) {
            Ok(sub) => sub,
            Err(err)
                if matches!(err, SyncError::Crypto(_) | SyncError::Keying(_)) && doc_from_cache =>
            {
                evidence = evidence.max(Evidence::Served);
                evict_link_set_projections(ports.exec, document_id, target_container_id);
                continue;
            }
            Err(err) => return Err(err),
        };
        // Signing took reads, and the user goes on working meanwhile.
        if !change.is_wanted_for(ports.storage, ports.client.requests_sent(), &doc_proj)? {
            return Ok(unchanged_link_set(document_id, &parsed));
        }
        let is_last = conflicts + 1 == MAX_LINK_SET_ATTEMPTS;
        // A read may also have shown a later state of a folder that the document stays in.
        // The document's key was then wrapped for a folder key that somebody removed since
        // still has.
        if document_projection_is_current(ports.storage, &doc_proj)? {
            let sent = post_and_commit_link_set(ports, &path, document_id, sub, !is_last, now_iso)?;
            if let Some(outcome) = sent {
                return Ok(outcome);
            }
        } else if is_last {
            let folder = Recipient::Folder(target_container_id.to_owned());
            return Err(SyncError::RecipientBehind(folder));
        }
        conflicts += 1;
        evidence = evidence.max(Evidence::Served);
        evict_link_set_projections(ports.exec, document_id, target_container_id);
    }
}

#[cfg(test)]
#[path = "document_link_set_overtaken_tests.rs"]
mod overtaken_tests;
