//! Document link-set mutations (`POST /documents/{id}/link` and
//! `POST /documents/{id}/unlink`) over verified container/document projections.

use serde_json::Value;
use tearleads_client::ports::{BulkCryptoPort, ClockPort, HttpPort, RngPort, StoragePort};

#[path = "document_link_set_attachments.rs"]
pub(in crate::sync) mod attachments;
#[path = "document_link_set_submit.rs"]
pub(in crate::sync) mod submit;

use self::attachments::LinkedAttachments;
use self::submit::{
    LinkSetEventInput, LinkSetPinCheck, UpdatedDocProjectionInput,
    check_link_set_pin_before_submit, post_and_commit_link_set, sign_link_set_event,
};
use crate::sync::SyncError;
use crate::sync::crawl::places::places_parse::parse_signed_projection_places;
use crate::sync::crawl::refuted_roles::ensure_destination_role_unchanged;
use crate::sync::crawl::signed_places::cached_place_needs_refresh;
use crate::sync::documents::document_link_set_authority::{
    Evidence, assert_link_set_author_access,
};
use crate::sync::documents::document_link_set_blobs::BlobRewrapTarget;
use crate::sync::documents::document_link_set_bundle::{
    DocumentLinkSetChange, LinkSetBundleSpec, build_link_set_content_key_bundle,
    collect_keks_for_link_set,
};
use crate::sync::documents::document_link_set_helpers::prepare_blob_rewraps;
pub use crate::sync::documents::document_link_set_helpers::replay_document_placement_intent;
use crate::sync::documents::document_link_set_load::{
    LinkSetAttempts, VerifiedLinkSetContainer, VerifiedLinkSetDocument,
    assert_folders_not_overtaken, check_idempotent_link_set, load_current_document,
    load_target_container_projection, read_link_target_role, resolve_next_link_targets,
    unchanged_link_set,
};
use crate::sync::documents::document_link_set_parse::{
    ParsedDocLinkState, authorizing_path_refs_for_link_set, container_path_refs,
    parse_doc_link_state, parse_existing_doc_wrap_targets, target_wrap_from_container_projection,
};
pub use crate::sync::documents::document_link_set_parse::{
    ParsedLinkSetRewindBundle, parse_link_set_rewind_bundle,
};
use crate::sync::folders::folder_key_currency::assert_linked_folder_keys_current;
use crate::sync::folders::folder_key_parse::parse_linked_folder_keys_check;
use crate::sync::ids::{ContainerId, DocumentId, ManifestHash, OrganizationId};
use crate::sync::mutations::stale_document_folders::StaleDocumentFolders;
use crate::sync::proj::projections_citations::HeldProjectionCitations;
use crate::sync::runner::executor::DefaultSyncLaneExecutor;
use crate::sync::steps::repair::step_recipient_refresh::MutationPorts;
use crate::sync::transport::http::SyncHttpClient;
use crate::sync::trust::recipient_checkpoints::Recipient;
use crate::sync::validate_path_segment;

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

pub(in crate::sync) struct PreparedLinkSetSubmission {
    pub(in crate::sync) req_body: Value,
    pub(in crate::sync) next_linked_ids: Vec<String>,
    pub(in crate::sync) next_manifest_hash: String,
    pub(in crate::sync) final_ck_epoch: u32,
    pub(in crate::sync) rotated: bool,
    pub(in crate::sync) primed_projection: VerifiedLinkSetDocument,
}

fn prepare_link_set_target_and_attachments<S, H, K, C, R>(
    ports: &mut MutationPorts<'_, '_, S, H, K, C, R>,
    t: &LinkSetAttemptTarget<'_>,
    mut target_proj: VerifiedLinkSetContainer,
    attachments: &mut LinkedAttachments,
    ask_again: bool,
) -> Result<VerifiedLinkSetContainer, SyncError>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
    C: BulkCryptoPort + ?Sized,
    R: RngPort + ?Sized,
{
    // Nothing is encrypted for a folder that the document leaves.
    if t.op == DocumentLinkSetOp::Link {
        target_proj = target_proj.renew_for_moved_note(ports, t.document_id, t.now_iso)?;
        // That can also have renewed a folder that the document is in.
        assert_folders_not_overtaken(ports.storage, t.doc_proj)?;
    }
    // Loading or renewing `target_proj` may warm a newer group key, or the
    // server may have returned a stale linked folder after repair.
    let raw_doc = t.doc_proj.as_raw();
    let stale = StaleDocumentFolders::of(ports.storage, raw_doc, ports.exec.group_policies())?;
    let linked_check = parse_linked_folder_keys_check(raw_doc)?;
    assert_linked_folder_keys_current(&linked_check, stale)?;
    attachments.read(
        ports,
        t.document_id,
        t.parsed.org_id,
        t.doc_proj,
        ask_again,
        t.now_iso,
    )?;
    Ok(target_proj)
}

fn prepare_link_set_submission<S, H, K, C, R>(
    ports: &mut MutationPorts<'_, '_, S, H, K, C, R>,
    t: &LinkSetAttemptTarget<'_>,
    target_proj: VerifiedLinkSetContainer,
    attachments: &mut LinkedAttachments,
    ask_again: bool,
) -> Result<PreparedLinkSetSubmission, SyncError>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
    C: BulkCryptoPort + ?Sized,
    R: RngPort + ?Sized,
{
    let target_proj =
        prepare_link_set_target_and_attachments(ports, t, target_proj, attachments, ask_again)?;
    let target_wrap = target_wrap_from_container_projection(target_proj.as_raw())?;
    let target_path_refs = container_path_refs(target_proj.as_raw())?;
    let existing_targets = parse_existing_doc_wrap_targets(t.doc_proj.as_raw())?;
    let (next_targets, next_linked_ids) =
        resolve_next_link_targets(existing_targets, t.op, t.target_container_id, &target_wrap);
    let mut collected_keks =
        collect_keks_for_link_set(ports.exec, ports.crypto, t.doc_proj, &target_proj)?;
    let blob_rewraps = prepare_blob_rewraps(
        ports,
        BlobRewrapTarget {
            document_id: DocumentId::new(t.document_id),
            organization_id: OrganizationId::new(t.parsed.org_id),
        },
        t.doc_proj,
        &t.parsed.current_linked,
        &next_targets,
        &mut collected_keks,
        attachments,
    )?;
    let (auth_path_refs, auth_hashes) =
        authorizing_path_refs_for_link_set(t.doc_proj.as_raw(), t.op, t.target_container_id)?;
    let signed = sign_link_set_event(
        ports.exec,
        ports.rng,
        &LinkSetEventInput {
            document_id: DocumentId::new(t.document_id),
            op: t.op,
            parsed: t.parsed,
            target_wrap: &target_wrap,
            auth_hashes: &auth_hashes,
            next_linked_ids: &next_linked_ids,
            now_iso: t.now_iso,
        },
        &target_path_refs.dep_hashes,
        blob_rewraps,
    )?;
    let built_bundle = build_link_set_content_key_bundle(
        ports.storage,
        ports.client,
        ports.crypto,
        ports.rng,
        LinkSetBundleSpec {
            document_id: t.document_id,
            org_id: t.parsed.org_id,
            op: t.op,
            doc_proj: t.doc_proj,
            current_ck_epoch: t.parsed.current_ck_epoch,
            current_commitment: t.parsed.current_commitment,
            next_manifest_hash: &signed.next_manifest_hash,
            next_targets: &next_targets,
            collected_keks: &collected_keks,
            auth_hashes,
            author: ports.exec.author(),
            now_iso: t.now_iso,
        },
    )?;
    let primed_projection = VerifiedLinkSetDocument::build_primed(
        &UpdatedDocProjectionInput {
            document_id: DocumentId::new(t.document_id),
            target_container_id: ContainerId::new(t.target_container_id),
            op: t.op,
            next_manifest_hash: ManifestHash::new(&signed.next_manifest_hash),
            next_targets: &next_targets,
        },
        t.doc_proj,
        &target_proj,
        &signed,
        &built_bundle,
    );
    let req_body = crate::json_obj! {
        "authorizingContainerPathRefs": auth_path_refs,
        "body": signed.body,
        "contentKeyBundle": built_bundle.request_bundle,
        "event": signed.signed_event,
        "expectedManifestHash": &signed.next_manifest_hash,
        "targetContainerPathRefs": target_path_refs.refs,
    };
    Ok(PreparedLinkSetSubmission {
        req_body,
        next_linked_ids,
        next_manifest_hash: signed.next_manifest_hash,
        final_ck_epoch: built_bundle.final_ck_epoch,
        rotated: built_bundle.final_ck_epoch > t.parsed.current_ck_epoch,
        primed_projection,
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
    let mut attempts = LinkSetAttempts::of(document_id, target_container_id);
    let mut attachments = LinkedAttachments::default();
    let mut rewind_audited = false;
    let chosen_role = read_link_target_role(ports.storage, op, target_container_id)?;
    loop {
        let evidence = attempts.evidence;
        let may_use_cache = evidence == Evidence::Cached;
        let checked = evidence.held(ports.exec, document_id, target_container_id);
        let (doc_proj, doc_from_cache) =
            load_current_document(ports, document_id, may_use_cache, now_iso)?;
        ensure_destination_role_unchanged(
            ports.storage,
            target_container_id,
            chosen_role.as_deref(),
        )?;
        let parsed = parse_doc_link_state(doc_proj.as_raw())?;
        let app_kind = ports.exec.default_app_kind().to_owned();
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
        match check_link_set_pin_before_submit(
            ports.storage,
            &LinkSetPinCheck {
                api_origin: ports.client.api_origin(),
                app_kind: &app_kind,
                document_id: DocumentId::new(document_id),
                doc_from_cache,
                now_iso,
            },
            &doc_proj,
            &mut rewind_audited,
        ) {
            Ok(true) => {
                attempts.read_again(ports.exec);
                continue;
            }
            Ok(false) => {}
            Err(err) => {
                ports.exec.remove_verified_doc_projection(document_id);
                return Err(err);
            }
        }
        let target = LinkSetAttemptTarget {
            document_id,
            target_container_id,
            op,
            chosen_role: chosen_role.as_deref(),
            doc_proj: &doc_proj,
            doc_from_cache,
            parsed: &parsed,
            checked,
            now_iso,
        };
        let Some(sub) = build_link_set_attempt(ports, &target, &mut attempts, &mut attachments)?
        else {
            continue;
        };
        // Signing took reads, and the user goes on working meanwhile.
        if !change.is_wanted_for(ports.storage, ports.client.requests_sent(), &doc_proj)? {
            return Ok(unchanged_link_set(document_id, &parsed));
        }
        match post_and_commit_link_set(ports, &path, document_id, sub, now_iso) {
            Err(conflict) if conflict.is_http_status(409) => {
                attempts.start_over(ports.exec, conflict)?;
            }
            Err(bad_req) if doc_from_cache && bad_req.is_http_status(400) => {
                attempts.read_again(ports.exec);
            }
            done => return done,
        }
    }
}

struct LinkSetAttemptTarget<'a> {
    document_id: &'a str,
    target_container_id: &'a str,
    op: DocumentLinkSetOp,
    chosen_role: Option<&'a str>,
    doc_proj: &'a VerifiedLinkSetDocument,
    doc_from_cache: bool,
    parsed: &'a ParsedDocLinkState<'a>,
    checked: Evidence,
    now_iso: &'a str,
}

fn build_link_set_attempt<S, H, K, C, R>(
    ports: &mut MutationPorts<'_, '_, S, H, K, C, R>,
    t: &LinkSetAttemptTarget<'_>,
    attempts: &mut LinkSetAttempts<'_>,
    attachments: &mut LinkedAttachments,
) -> Result<Option<PreparedLinkSetSubmission>, SyncError>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
    C: BulkCryptoPort + ?Sized,
    R: RngPort + ?Sized,
{
    let may_use_cache = attempts.evidence == Evidence::Cached;
    let (target_proj, target_from_cache) = load_target_container_projection(
        ports,
        t.target_container_id,
        t.op,
        t.chosen_role,
        may_use_cache,
        t.now_iso,
    )?;
    // The target's path also shows the folders above it, and the document can be in those.
    match assert_folders_not_overtaken(ports.storage, t.doc_proj) {
        Err(behind @ SyncError::RecipientBehind(_)) => {
            attempts.start_over(ports.exec, behind)?;
            return Ok(None);
        }
        compared => compared?,
    }
    match assert_link_set_author_access(ports.exec, t.op, t.doc_proj, &target_proj, t.parsed) {
        Err(denied @ SyncError::ContainerAuthorAccess(_)) => {
            let next =
                t.checked
                    .next(ports, t.doc_proj, &target_proj, t.parsed.org_id, t.now_iso)?;
            attempts.evidence = next.ok_or(denied)?;
            attempts.read_again(ports.exec);
            return Ok(None);
        }
        access => access?,
    }
    if target_from_cache
        && t.op != DocumentLinkSetOp::Unlink
        && let Some(local_id) = ports.moved_note_local_id(t.document_id)?
        && cached_place_needs_refresh(
            ports.exec,
            ports.storage,
            ports.exec.default_app_kind.as_str(),
            &local_id,
            &parse_signed_projection_places(target_proj.as_raw(), None)?,
        )?
    {
        attempts.read_again(ports.exec);
        return Ok(None);
    }
    match prepare_link_set_submission(ports, t, target_proj, attachments, !may_use_cache) {
        Ok(sub) => Ok(Some(sub)),
        Err(behind @ SyncError::RecipientBehind(Recipient::Folder(_))) => {
            attempts.start_over(ports.exec, behind)?;
            Ok(None)
        }
        Err(err)
            if matches!(err, SyncError::Crypto(_) | SyncError::Keying(_)) && t.doc_from_cache =>
        {
            attempts.read_again(ports.exec);
            Ok(None)
        }
        Err(err) => Err(err),
    }
}

#[cfg(test)]
#[path = "document_link_set_overtaken_tests.rs"]
mod overtaken_tests;
