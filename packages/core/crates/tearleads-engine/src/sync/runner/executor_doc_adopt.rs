//! 409 conflict adoption for local-only documents (`documents.document_id IS NULL`)
//! using deterministic `derive_stable_document_id`, and what a listing does with them.

use tearleads_client::ports::{ClockPort, HttpPort, RngPort, SqlQuery, SqlValue, StoragePort};
use tearleads_client::repos::containers::get_container;
use tearleads_client::repos::documents::{
    DocumentRecord, DocumentSyncFailure, clear_document_create_targets, find_document_by_server_id,
    get_document, get_document_projection, list_document_create_targets,
    replace_document_container_links, set_document_sync_failure,
    update_document_projection_container, upsert_document,
};
use tearleads_client::repos::{RepoError, run_in_savepoint};

use crate::sync::SyncError;
use crate::sync::crawl::containers_types::build_discovered_document_record;
use crate::sync::crawl::containers_wire::ContainerDocumentSummaryWire;
use crate::sync::crawl::listing_reads::owe_first_document_read;
use crate::sync::documents::document_write::random_uuid_v4;
use crate::sync::held_placements::VerifiedDocumentHeadRef as DocHead;
use crate::sync::placements::held_placements::shows_listed_head;
use crate::sync::proj::projections_citations::HeldProjectionCitations;
use crate::sync::runner::executor::DefaultSyncLaneExecutor;
use crate::sync::runner::executor_doc_adopt_cleanup::{
    discard_unedited_auto_self_contact_duplicate, discard_unedited_discovery_shell,
    is_foreign_document_create_failure, park_foreign_document_create,
};
use crate::sync::runner::executor_doc_adopt_move::{
    AdoptedLinksSpec, BirthManifestMatch, apply_adopted_links_and_optional_move,
    classify_birth_manifest_match, extract_adopted_manifest_meta,
    find_discovery_adoption_candidate, record_adopt_failure, resolve_local_move_target,
};
use crate::sync::runner::executor_doc_promote::LocalDocumentPromoteOutcome;
use crate::sync::runner::executor_trust::fetch_and_verify_document_projection;
use crate::sync::transport::http::SyncHttpClient;

pub(in crate::sync) fn update_local_document_projection_and_links<S: StoragePort + ?Sized>(
    tx: &mut S,
    local_id: &str,
    document_id: &str,
    org_id: &str,
    linked_container_ids: &[&str],
    now_iso: &str,
) -> Result<(), RepoError> {
    let _ = tx.exec(&SqlQuery {
        sql: r#"UPDATE "document_projection"
                SET document_id = ?1, organization_id = ?2, updated_at = ?3
                WHERE local_id = ?4"#
            .to_owned(),
        bindings: vec![
            SqlValue::Text(document_id.to_owned()),
            SqlValue::Text(org_id.to_owned()),
            SqlValue::Text(now_iso.to_owned()),
            SqlValue::Text(local_id.to_owned()),
        ],
    })?;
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

/// Parameters for [`DefaultSyncLaneExecutor::adopt_conflicted_document_manifest`].
pub(in crate::sync) struct AdoptConflictedDocInput<'a> {
    pub(in crate::sync) app_kind: &'a str,
    pub(in crate::sync) local_id: &'a str,
    pub(in crate::sync) container_id: &'a str,
    pub(in crate::sync) expected_org_id: &'a str,
    pub(in crate::sync) document_id: &'a str,
    pub(in crate::sync) now_iso: &'a str,
}

impl DefaultSyncLaneExecutor {
    pub(in crate::sync) fn adopt_conflicted_document_manifest<
        S: StoragePort + ?Sized,
        H: HttpPort + ?Sized,
        K: ClockPort + ?Sized,
        R: RngPort + ?Sized,
    >(
        &mut self,
        storage: &mut S,
        client: &mut SyncHttpClient<'_, H, K>,
        rng: &mut R,
        held_citations: &mut HeldProjectionCitations,
        input: &AdoptConflictedDocInput<'_>,
    ) -> Result<LocalDocumentPromoteOutcome, SyncError> {
        let (app_kind, local_id, container_id, expected_org_id, document_id, now_iso) = (
            input.app_kind,
            input.local_id,
            input.container_id,
            input.expected_org_id,
            input.document_id,
            input.now_iso,
        );
        let doc_proj = match fetch_and_verify_document_projection(
            self,
            storage,
            client,
            held_citations,
            document_id,
            now_iso,
        ) {
            Ok(proj) => proj,
            Err(SyncError::HttpStatus(http)) if http.status == 403 => {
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
        let author_user_id = self.author().signer_user_id.clone();
        let prior_targets = list_document_create_targets(storage, app_kind, local_id)?;
        let (birth_linked_ids, matched_prior) = match classify_birth_manifest_match(
            &doc_proj,
            expected_org_id,
            container_id,
            &prior_targets,
            &author_user_id,
        ) {
            BirthManifestMatch::Foreign => {
                return park_foreign_document_create(
                    storage,
                    app_kind,
                    local_id,
                    container_id,
                    document_id,
                    now_iso,
                );
            }
            BirthManifestMatch::CurrentTarget { birth_linked_ids } => (birth_linked_ids, false),
            BirthManifestMatch::PriorAttemptedTarget { birth_linked_ids } => {
                (birth_linked_ids, true)
            }
        };
        let (current_linked, access_epoch, access_hash) =
            extract_adopted_manifest_meta(DocHead::from_verified(&doc_proj), container_id);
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
        persist_adopted_conflicted_doc(
            storage,
            input,
            &AdoptedDocCommit {
                birth_linked: &birth_linked_ids,
                server_linked: &current_linked,
                matched_prior,
                access_epoch,
                access_hash: &access_hash,
                move_intent_id: &move_intent_id,
            },
        )?;
        Ok(LocalDocumentPromoteOutcome::Created {
            local_id: local_id.to_owned(),
            document_id: document_id.to_owned(),
        })
    }
}

struct AdoptedDocCommit<'a> {
    birth_linked: &'a [String],
    server_linked: &'a [String],
    matched_prior: bool,
    access_epoch: i64,
    access_hash: &'a Option<String>,
    move_intent_id: &'a str,
}

fn persist_adopted_conflicted_doc<S: StoragePort + ?Sized>(
    storage: &mut S,
    input: &AdoptConflictedDocInput<'_>,
    commit: &AdoptedDocCommit<'_>,
) -> Result<(), SyncError> {
    run_in_savepoint(storage, "adopt_conflicted_local_doc", |tx| {
        let Some(mut live) = get_document(tx, input.app_kind, input.local_id)? else {
            return Ok(());
        };
        if live.document_id.is_some() {
            return Ok(());
        }
        // A backup can call any note new, so a create out of one moves nothing.
        let local_move_target = if live.restored_from_backup {
            None
        } else {
            resolve_local_move_target(
                tx,
                input.local_id,
                input.container_id,
                commit.birth_linked,
                commit.matched_prior,
            )?
        };
        live.restored_from_backup = false;
        live.document_id = Some(input.document_id.to_owned());
        live.access_epoch = commit.access_epoch;
        live.access_state_hash.clone_from(commit.access_hash);
        live.sync_failure = DocumentSyncFailure::None;
        input.now_iso.clone_into(&mut live.updated_at);
        let _ = upsert_document(tx, &live)?;
        clear_document_create_targets(tx, input.app_kind, input.local_id)?;
        owe_first_document_read(
            tx,
            input.local_id,
            input.document_id,
            commit.access_epoch,
            input.now_iso,
        )?;
        apply_adopted_links_and_optional_move(
            tx,
            &AdoptedLinksSpec {
                local_id: input.local_id,
                document_id: input.document_id,
                org_id: input.expected_org_id,
                birth_linked: commit.birth_linked,
                server_linked: commit.server_linked,
                local_move_target: local_move_target.as_deref(),
                move_intent_id: commit.move_intent_id,
                now_iso: input.now_iso,
            },
        )
    })?;
    Ok(())
}

/// Reports whether `item` names a document that this device has yet to create,
/// and lets that create be sent again if a refusal held it back.
///
/// A listing is unsigned, so it never gives a pending create its server id
/// (`DocumentCreateAdoption.tla`): a server could list somebody else's document
/// there, and the text would leave under that person's key. If the document is
/// this device's own, whose answer was lost, the server refuses the second
/// create, and [`DefaultSyncLaneExecutor::adopt_conflicted_document_manifest`] reads the signed history.
fn is_awaited_by_pending_create<S: StoragePort + ?Sized>(
    tx: &mut S,
    app_kind: &str,
    container_id: &str,
    item: &ContainerDocumentSummaryWire,
    now_iso: &str,
) -> Result<bool, RepoError> {
    let Some(local_id) = find_discovery_adoption_candidate(tx, app_kind, container_id, &item.id)?
    else {
        return Ok(false);
    };
    let Some(doc) = get_document(tx, app_kind, &local_id)? else {
        return Ok(false);
    };
    if doc.document_id.is_some() || is_foreign_document_create_failure(&doc.sync_failure) {
        return Ok(false);
    }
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
    Ok(true)
}

pub(in crate::sync) struct ListedDocument {
    pub(in crate::sync) record: Box<DocumentRecord>,
    /// The listing is not older than the record, so it waits for a queued move.
    pub(in crate::sync) is_current: bool,
    /// The listing names another head than the one that the record shows.
    pub(in crate::sync) state_changed: bool,
}

impl ListedDocument {
    /// A record that this listing was the first to name.
    const fn first(record: Box<DocumentRecord>) -> Self {
        Self {
            record,
            is_current: true,
            state_changed: false,
        }
    }
}

pub(in crate::sync) enum ResolvedDiscoveredDoc {
    Upsert(ListedDocument),
    /// The listing names a pending create, which has to be sent again first.
    DeferredCreateRetry,
    Ignore,
}

/// Resolves the row for a document summary on `container_id`, leaving one that
/// matches a local-only document (by `recovery_document_id` or
/// `derive_stable_document_id(local_id)`) to the retry of its create.
///
/// The summary is unsigned, so a known document keeps its epoch, head and access
/// level until its signed head is read.
pub(in crate::sync) fn resolve_discovered_doc_record<S: StoragePort + ?Sized>(
    tx: &mut S,
    app_kind: &str,
    container_id: &str,
    item: &ContainerDocumentSummaryWire,
    new_row_salt: &str,
    now_iso: &str,
) -> Result<ResolvedDiscoveredDoc, RepoError> {
    if let Some(mut doc) = find_document_by_server_id(tx, app_kind, &item.id)? {
        let state_changed = !shows_listed_head(tx, &doc, item)?;
        let is_current = item.current_access_epoch >= doc.access_epoch;
        now_iso.clone_into(&mut doc.updated_at);
        return Ok(ResolvedDiscoveredDoc::Upsert(ListedDocument {
            record: Box::new(doc),
            is_current,
            state_changed,
        }));
    }
    if is_awaited_by_pending_create(tx, app_kind, container_id, item, now_iso)? {
        return Ok(ResolvedDiscoveredDoc::DeferredCreateRetry);
    }
    if get_document(tx, app_kind, &item.id)?.is_some() {
        return Ok(ResolvedDiscoveredDoc::Ignore);
    }
    let folder = get_container(tx, container_id)?;
    let level = folder.map_or_else(|| "read".to_owned(), |row| row.effective_access_level);
    Ok(ResolvedDiscoveredDoc::Upsert(ListedDocument::first(
        Box::new(build_discovered_document_record(
            app_kind,
            item,
            &level,
            new_row_salt,
            now_iso,
        )),
    )))
}
