//! Discovery-time adoption and 409 conflict adoption for local-only documents
//! (`documents.document_id IS NULL`) using deterministic `derive_stable_document_id`.

use tearleads_client::ports::{ClockPort, HttpPort, RngPort, SqlQuery, SqlValue, StoragePort};
use tearleads_client::repos::containers::get_container;
use tearleads_client::repos::documents::{
    DocumentRecord, DocumentSyncFailure, clear_document_create_targets,
    delete_document_local_records, find_document_by_server_id, get_document,
    get_document_projection, list_document_container_links, list_document_create_targets,
    replace_document_container_links, set_document_sync_failure,
    update_document_projection_container, upsert_document,
};
use tearleads_client::repos::history::list_queued_history_updates;
use tearleads_client::repos::{RepoError, run_in_savepoint};

use crate::auth::derive_stable_document_id;
use crate::crdt::document_shape::{
    RawFieldValue, list_document_attachments, list_document_rows, read_document_text,
    read_raw_structured_fields,
};
use crate::materializer::delete_document_projections;

use super::SyncError;
use super::containers_types::build_discovered_document_record;
use super::containers_wire::ContainerDocumentSummaryWire;
use super::document_write::random_uuid_v4;
use super::executor::DefaultSyncLaneExecutor;
use super::executor_doc_adopt_move::{
    AdoptedLinksSpec, BirthManifestMatch, apply_adopted_links_and_optional_move,
    classify_birth_manifest_match, extract_adopted_manifest_meta,
    find_discovery_adoption_candidate, record_adopt_failure, resolve_local_move_target,
};
use super::executor_doc_promote::LocalDocumentPromoteOutcome;
use super::executor_trust::fetch_and_verify_document_projection;
use super::http::SyncHttpClient;
use super::projections_citations::HeldProjectionCitations;
use super::tail_settlement::reconstruct_document_from_storage;

pub(super) fn update_local_document_projection_and_links<S: StoragePort + ?Sized>(
    tx: &mut S,
    local_id: &str,
    document_id: &str,
    org_id: Option<&str>,
    linked_container_ids: &[&str],
    now_iso: &str,
) -> Result<(), RepoError> {
    if let Some(org) = org_id {
        let _ = tx.exec(&SqlQuery {
            sql: r#"UPDATE "document_projection"
                    SET document_id = ?1, organization_id = ?2, updated_at = ?3
                    WHERE local_id = ?4"#
                .to_owned(),
            bindings: vec![
                SqlValue::Text(document_id.to_owned()),
                SqlValue::Text(org.to_owned()),
                SqlValue::Text(now_iso.to_owned()),
                SqlValue::Text(local_id.to_owned()),
            ],
        })?;
    } else {
        let _ = tx.exec(&SqlQuery {
            sql: r#"UPDATE "document_projection"
                    SET document_id = ?1, updated_at = ?2
                    WHERE local_id = ?3"#
                .to_owned(),
            bindings: vec![
                SqlValue::Text(document_id.to_owned()),
                SqlValue::Text(now_iso.to_owned()),
                SqlValue::Text(local_id.to_owned()),
            ],
        })?;
    }
    if local_id != document_id {
        let _ = tx.exec(&SqlQuery {
            sql: r#"DELETE FROM "document_container_projection" WHERE document_id = ?1"#.to_owned(),
            bindings: vec![SqlValue::Text(local_id.to_owned())],
        })?;
    }
    if !linked_container_ids.is_empty() {
        replace_document_container_links(tx, document_id, linked_container_ids, now_iso)?;
        if let Some(proj) = get_document_projection(tx, local_id)? {
            let still_linked = proj
                .container_id
                .as_deref()
                .is_some_and(|cid| linked_container_ids.contains(&cid));
            if !still_linked {
                update_document_projection_container(
                    tx,
                    local_id,
                    linked_container_ids.first().copied(),
                    now_iso,
                )?;
            }
        }
    }
    Ok(())
}

const SELF_CONTACT_LOCAL_ID_PREFIX: &str = "self_contact_v1_";

pub(super) fn is_unedited_auto_self_contact_duplicate<S: StoragePort + ?Sized>(
    storage: &mut S,
    app_kind: &str,
    local_id: &str,
    existing_remote: &DocumentRecord,
    container_id: &str,
) -> Result<bool, SyncError> {
    if app_kind != crate::editing::DOCUMENTS_APP_KIND
        || !local_id.starts_with(SELF_CONTACT_LOCAL_ID_PREFIX)
    {
        return Ok(false);
    }
    let remote_links = list_document_container_links(
        storage,
        existing_remote
            .document_id
            .as_deref()
            .unwrap_or(&existing_remote.local_id),
    )?;
    if !remote_links.iter().any(|cid| cid == container_id) {
        return Ok(false);
    }
    let Ok(rec) = reconstruct_document_from_storage(storage, app_kind, local_id, 1) else {
        return Ok(false);
    };
    if !read_document_text(&rec.doc).trim().is_empty()
        || !list_document_rows(&rec.doc).is_empty()
        || !list_document_attachments(&rec.doc).is_empty()
    {
        return Ok(false);
    }
    Ok(read_raw_structured_fields(&rec.doc)
        .into_sorted_vec()
        .into_iter()
        .all(|(k, v)| {
            matches!(k.as_str(), "isSelf" | "userId" | "encapsulationPublicKey")
                || matches!(v, RawFieldValue::Null)
                || matches!(v, RawFieldValue::String(ref s) if s.trim().is_empty())
        }))
}

pub(super) fn discard_unedited_auto_self_contact_duplicate<S: StoragePort + ?Sized>(
    storage: &mut S,
    app_kind: &str,
    local_id: &str,
    existing_remote: &DocumentRecord,
    container_id: &str,
) -> Result<bool, SyncError> {
    if !is_unedited_auto_self_contact_duplicate(
        storage,
        app_kind,
        local_id,
        existing_remote,
        container_id,
    )? {
        return Ok(false);
    }
    delete_document_projections(storage, local_id)?;
    let _ = delete_document_local_records(storage, app_kind, local_id)?;
    Ok(true)
}

pub(super) fn discard_unedited_discovery_shell<S: StoragePort + ?Sized>(
    storage: &mut S,
    app_kind: &str,
    local_id: &str,
    document_id: &str,
) -> Result<bool, RepoError> {
    let Some(existing_remote) = find_document_by_server_id(storage, app_kind, document_id)? else {
        return Ok(false);
    };
    if existing_remote.local_id == local_id
        || existing_remote.local_id != document_id
        || !list_queued_history_updates(storage, app_kind, &existing_remote.local_id)?.is_empty()
    {
        return Ok(false);
    }
    delete_document_projections(storage, &existing_remote.local_id)?;
    let _ = delete_document_local_records(storage, app_kind, &existing_remote.local_id)?;
    Ok(true)
}

fn resolve_existing_remote_conflict<S: StoragePort + ?Sized>(
    storage: &mut S,
    app_kind: &str,
    local_id: &str,
    container_id: &str,
    document_id: &str,
    current_linked: &[String],
) -> Result<Option<LocalDocumentPromoteOutcome>, SyncError> {
    let Some(existing_remote) = find_document_by_server_id(storage, app_kind, document_id)? else {
        return Ok(None);
    };
    if existing_remote.local_id == local_id {
        return Ok(None);
    }
    if discard_unedited_auto_self_contact_duplicate(
        storage,
        app_kind,
        local_id,
        &existing_remote,
        container_id,
    )? {
        return Ok(Some(LocalDocumentPromoteOutcome::AlreadyAssigned {
            local_id: existing_remote.local_id,
            document_id: Some(document_id.to_owned()),
        }));
    }
    if discard_unedited_discovery_shell(storage, app_kind, local_id, document_id)? {
        return Ok(None);
    }
    Ok(Some(LocalDocumentPromoteOutcome::AlreadyExists {
        container_id: current_linked
            .first()
            .cloned()
            .unwrap_or_else(|| container_id.to_owned()),
        document_id: document_id.to_owned(),
    }))
}

#[allow(clippy::too_many_arguments)]
pub(super) fn adopt_conflicted_document_manifest<S, H, K, R>(
    exec: &mut DefaultSyncLaneExecutor,
    storage: &mut S,
    client: &mut SyncHttpClient<'_, H, K>,
    rng: &mut R,
    held_citations: &mut HeldProjectionCitations,
    app_kind: &str,
    local_id: &str,
    container_id: &str,
    expected_org_id: &str,
    document_id: &str,
    now_iso: &str,
) -> Result<LocalDocumentPromoteOutcome, SyncError>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
    R: RngPort + ?Sized,
{
    let doc_proj = match fetch_and_verify_document_projection(
        exec,
        storage,
        client,
        held_citations,
        document_id,
        now_iso,
    ) {
        Ok(proj) => proj,
        Err(SyncError::HttpStatus { status: 403, .. }) => {
            record_adopt_failure(
                storage,
                app_kind,
                local_id,
                Some("write_access_denied"),
                "Write access to this document was lost",
                now_iso,
            )?;
            return Ok(LocalDocumentPromoteOutcome::AccessDenied {
                local_id: local_id.to_owned(),
                document_id: document_id.to_owned(),
            });
        }
        Err(err) => return Err(err),
    };
    let author_user_id = exec.author().signer_user_id.clone();
    let prior_targets = list_document_create_targets(storage, app_kind, local_id)?;
    let (birth_linked_ids, matched_prior) = match classify_birth_manifest_match(
        &doc_proj,
        expected_org_id,
        container_id,
        &prior_targets,
        &author_user_id,
    ) {
        BirthManifestMatch::Foreign => {
            let msg = "Document create conflict belongs to another container or organization";
            record_adopt_failure(storage, app_kind, local_id, None, msg, now_iso)?;
            return Err(SyncError::protocol(msg));
        }
        BirthManifestMatch::CurrentTarget { birth_linked_ids } => (birth_linked_ids, false),
        BirthManifestMatch::PriorAttemptedTarget { birth_linked_ids } => (birth_linked_ids, true),
    };
    let (current_linked, access_epoch, access_hash) =
        extract_adopted_manifest_meta(&doc_proj, container_id);
    if let Some(early) = resolve_existing_remote_conflict(
        storage,
        app_kind,
        local_id,
        container_id,
        document_id,
        &current_linked,
    )? {
        return Ok(early);
    }
    let move_intent_id = random_uuid_v4(rng)?;
    run_in_savepoint(storage, "adopt_conflicted_local_doc", |tx| {
        let Some(mut live) = get_document(tx, app_kind, local_id)? else {
            return Ok(());
        };
        if live.document_id.is_some() {
            return Ok(());
        }
        let local_move_target = resolve_local_move_target(
            tx,
            local_id,
            container_id,
            &birth_linked_ids,
            matched_prior,
        )?;
        live.document_id = Some(document_id.to_owned());
        live.access_epoch = access_epoch;
        live.access_state_hash.clone_from(&access_hash);
        live.sync_failure = DocumentSyncFailure::None;
        now_iso.clone_into(&mut live.updated_at);
        let _ = upsert_document(tx, &live)?;
        clear_document_create_targets(tx, app_kind, local_id)?;
        apply_adopted_links_and_optional_move(
            tx,
            &AdoptedLinksSpec {
                local_id,
                document_id,
                org_id: expected_org_id,
                birth_linked: &birth_linked_ids,
                server_linked: &current_linked,
                local_move_target: local_move_target.as_deref(),
                move_intent_id: &move_intent_id,
                now_iso,
            },
        )
    })?;
    Ok(LocalDocumentPromoteOutcome::Created {
        local_id: local_id.to_owned(),
        document_id: document_id.to_owned(),
    })
}

pub(super) enum DiscoveryAdoption {
    NoMatch,
    Adopted(Box<DocumentRecord>),
    /// Multiple or unlinked attempted create targets make the birth folder
    /// ambiguous without reading the signed birth manifest; leave the local
    /// create pending so the verified 409 path decides without creating a shell.
    DeferToCreateRetry,
}

/// Checks whether a discovered remote document matches an existing local-only
/// document in `container_id` (via `recovery_document_id` or deterministic
/// `derive_stable_document_id(local_id)`), adopting `item.id` in place when the
/// birth container is unambiguous or deferring to the verified 409 create-retry
/// path when multiple or unlinked create targets make the birth folder unclear.
pub(super) fn adopt_local_only_document_on_discovery<S: StoragePort + ?Sized>(
    tx: &mut S,
    app_kind: &str,
    container_id: &str,
    item: &ContainerDocumentSummaryWire,
    now_iso: &str,
) -> Result<DiscoveryAdoption, RepoError> {
    let Some(local_id) = find_discovery_adoption_candidate(tx, app_kind, container_id, &item.id)?
    else {
        return Ok(DiscoveryAdoption::NoMatch);
    };
    let Some(mut doc) = get_document(tx, app_kind, &local_id)? else {
        return Ok(DiscoveryAdoption::NoMatch);
    };
    if doc.document_id.is_some() {
        return Ok(DiscoveryAdoption::NoMatch);
    }
    let prior_targets = list_document_create_targets(tx, app_kind, &local_id)?;
    let live_cid = get_document_projection(tx, &local_id)?
        .and_then(|proj| proj.container_id)
        .filter(|cid| !cid.is_empty());
    let desired_cid = live_cid.as_deref().unwrap_or(container_id);
    // Discovery carries unsigned listing fields, not the signed birth manifest.
    // When multiple targets were attempted (so an earlier attempt may have
    // failed offline) or the sole attempted target differs from `desired_cid`
    // and is not linked in the listing, leave the create pending for the 409
    // path to verify the birth manifest instead of guessing.
    let defer_retry = |tx: &mut S| -> Result<DiscoveryAdoption, RepoError> {
        if matches!(
            doc.sync_failure,
            DocumentSyncFailure::Failed { code: Some(ref c), .. } if c == "write_access_denied"
        ) {
            let _ = set_document_sync_failure(
                tx,
                app_kind,
                &local_id,
                &DocumentSyncFailure::None,
                now_iso,
            )?;
        }
        Ok(DiscoveryAdoption::DeferToCreateRetry)
    };
    let moved_from_prior_target = match prior_targets.as_slice() {
        [] => false,
        [only_target] => {
            if only_target == desired_cid {
                false
            } else if item
                .linked_container_ids
                .iter()
                .any(|linked| linked == only_target)
            {
                true
            } else {
                return defer_retry(tx);
            }
        }
        _ => return defer_retry(tx),
    };
    let move_org_id = if moved_from_prior_target {
        let Some(listed_ctr) = get_container(tx, container_id)? else {
            return defer_retry(tx);
        };
        Some(listed_ctr.organization_id)
    } else {
        None
    };
    doc.document_id = Some(item.id.clone());
    doc.access_epoch = item.current_access_epoch;
    doc.access_state_hash = Some(item.current_access_state_hash.clone());
    doc.effective_access_level
        .clone_from(&item.effective_access_level);
    now_iso.clone_into(&mut doc.updated_at);
    clear_document_create_targets(tx, app_kind, &local_id)?;
    if let Some(org_id) = move_org_id {
        let move_intent_id =
            derive_stable_document_id(&format!("adopt-move:{}:{desired_cid}:{now_iso}", item.id));
        apply_adopted_links_and_optional_move(
            tx,
            &AdoptedLinksSpec {
                local_id: &local_id,
                document_id: &item.id,
                org_id: &org_id,
                birth_linked: &prior_targets,
                server_linked: &item.linked_container_ids,
                local_move_target: Some(desired_cid),
                move_intent_id: &move_intent_id,
                now_iso,
            },
        )?;
    } else {
        update_local_document_projection_and_links(tx, &local_id, &item.id, None, &[], now_iso)?;
    }
    Ok(DiscoveryAdoption::Adopted(Box::new(doc)))
}

pub(super) enum ResolvedDiscoveredDoc {
    Upsert(Box<DocumentRecord>, bool),
    DeferredCreateRetry,
    Ignore,
}

/// Resolves the upserted `DocumentRecord` and whether to refresh links for a
/// discovered document summary on `container_id`, adopting matching local-only
/// documents by `recovery_document_id` or `derive_stable_document_id(local_id)`.
pub(super) fn resolve_discovered_doc_record<S: StoragePort + ?Sized>(
    tx: &mut S,
    app_kind: &str,
    container_id: &str,
    item: &ContainerDocumentSummaryWire,
    now_iso: &str,
) -> Result<ResolvedDiscoveredDoc, RepoError> {
    if let Some(mut doc) = find_document_by_server_id(tx, app_kind, &item.id)? {
        let is_fresh = item.current_access_epoch >= doc.access_epoch;
        if is_fresh {
            doc.access_epoch = item.current_access_epoch;
            doc.access_state_hash = Some(item.current_access_state_hash.clone());
            doc.effective_access_level
                .clone_from(&item.effective_access_level);
        }
        now_iso.clone_into(&mut doc.updated_at);
        return Ok(ResolvedDiscoveredDoc::Upsert(Box::new(doc), is_fresh));
    }
    match adopt_local_only_document_on_discovery(tx, app_kind, container_id, item, now_iso)? {
        DiscoveryAdoption::Adopted(adopted) => {
            return Ok(ResolvedDiscoveredDoc::Upsert(adopted, true));
        }
        DiscoveryAdoption::DeferToCreateRetry => {
            return Ok(ResolvedDiscoveredDoc::DeferredCreateRetry);
        }
        DiscoveryAdoption::NoMatch => {}
    }
    if get_document(tx, app_kind, &item.id)?.is_some() {
        return Ok(ResolvedDiscoveredDoc::Ignore);
    }
    Ok(ResolvedDiscoveredDoc::Upsert(
        Box::new(build_discovered_document_record(
            app_kind,
            item.id.clone(),
            item,
            now_iso,
        )),
        true,
    ))
}
