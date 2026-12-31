//! Remote creation (`POST /documents`) of existing local-only documents
//! (`documents.document_id IS NULL`) using deterministic
//! `derive_stable_document_id(local_id)` IDs.

use tearleads_client::ports::{ClockPort, HttpPort, RngPort, StoragePort};
use tearleads_client::repos::{
    checkpoints::{AccessManifestCheckpoint, advance_access_manifest_checkpoint},
    container_attribution::VerifiedAccessObjectKind,
    documents::{
        DocumentSyncFailure, clear_document_create_targets, find_document_by_server_id,
        get_document, record_document_create_target, upsert_document,
    },
    run_in_savepoint,
    verified_manifests::{VerifiedAccessManifestBundle, write_verified_manifest_bundles},
};
use tearleads_core::canonical::{compare_canonical_strings, sort_stable_by};

use super::executor::DefaultSyncLaneExecutor;
use super::executor_doc_adopt::AdoptConflictedDocInput;
use super::executor_doc_adopt_cleanup::{
    discard_unedited_auto_self_contact_duplicate, discard_unedited_discovery_shell,
    is_foreign_document_create_failure, is_refuted_folder_role_failure,
};
use super::executor_doc_adopt_move::{
    AdoptedLinksSpec, apply_adopted_links_and_optional_move,
    build_primed_doc_projection_from_create, resolve_local_move_target,
};
use super::executor_doc_ops::{SignedDocumentCreatePlan, build_document_create_plan_with_id};
use crate::auth::derive_stable_document_id;
use crate::blobs::PureRustBulkCrypto;
use crate::sync::SyncError;
use crate::sync::crawl::signed_places::{NewNoteFolderTarget, folder_for_new_note};
use crate::sync::documents::document_push::{
    InitialSeedUpdateInput, build_initial_seed_update_for_local_doc,
    settle_committed_initial_seed_update,
};
use crate::sync::documents::document_push_seed::{
    CommittedSeedSettlement, FrozenSeedOverride, PreparedInitialSeedUpdate,
};
use crate::sync::documents::document_write::{
    DocumentCreateAck, DocumentCreatePlanExpectation, create_document_on_server, random_uuid_v4,
};
use crate::sync::folders::folder_key_currency::new_document::FolderForNewDocument;
use crate::sync::ids::{ContainerId, DocumentId};
use crate::sync::proj::projections_citations::HeldProjectionCitations;
use crate::sync::provenance::access_records::{
    extract_access_event_from_bundle, record_verified_access_event,
};
use crate::sync::transport::http::SyncHttpClient;

/// Outcome of promoting an existing local-only document via `POST /documents`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum LocalDocumentPromoteOutcome {
    /// Document created on the server; local row adopted `document_id`.
    Created {
        /// Local document ID.
        local_id: String,
        /// Assigned server document ID.
        document_id: String,
    },
    /// Note waits until the user agrees with the signed place of its folder.
    Held,
    /// Server reported `409 Conflict` for deterministic `document_id`; crawl `container_id`.
    AlreadyExists {
        /// Container ID to crawl.
        container_id: String,
        /// Deterministic server document ID that conflicted.
        document_id: String,
    },
    /// Local row already received a `document_id` concurrently (or was deleted).
    AlreadyAssigned {
        /// Local document ID.
        local_id: String,
        /// Existing server document ID, if the row still exists.
        document_id: Option<String>,
    },
    /// Conflicted document create returned 403; recorded `write_access_denied`.
    AccessDenied {
        /// Local document ID.
        local_id: String,
        /// Deterministic server document ID returning 403.
        document_id: String,
    },
    /// Conflicted document create belongs to another folder/org/author; parked.
    CreateConflict {
        /// Local document ID.
        local_id: String,
        /// Deterministic server document ID owned by a foreign create.
        document_id: String,
    },
}

pub(in crate::sync) enum LocalPromotePreflight {
    Already(LocalDocumentPromoteOutcome),
    Ready { planned_document_id: String },
}

struct PromoteDocTarget<'a> {
    input: PromoteLocalDocumentInput<'a>,
    planned_document_id: &'a str,
}

pub(in crate::sync) struct PreparedPromoteAttempt {
    pub(in crate::sync) folder: FolderForNewDocument,
    pub(in crate::sync) used_primed: bool,
    pub(in crate::sync) plan: SignedDocumentCreatePlan,
    pub(in crate::sync) seed: Option<PreparedInitialSeedUpdate>,
    pub(in crate::sync) served_str: String,
}

pub(in crate::sync) fn prepare_local_doc_promotion<S: StoragePort + ?Sized>(
    storage: &mut S,
    app_kind: &str,
    local_id: &str,
    container_id: &str,
) -> Result<LocalPromotePreflight, SyncError> {
    let assigned = |lid: String, document_id: Option<String>| {
        LocalPromotePreflight::Already(LocalDocumentPromoteOutcome::AlreadyAssigned {
            local_id: lid,
            document_id,
        })
    };
    let Some(existing) = get_document(storage, app_kind, local_id)? else {
        return Ok(assigned(local_id.to_owned(), None));
    };
    if let Some(doc_id) = existing.document_id {
        return Ok(assigned(local_id.to_owned(), Some(doc_id)));
    }
    let planned_document_id = existing
        .recovery_document_id
        .clone()
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| derive_stable_document_id(local_id));
    if is_refuted_folder_role_failure(&existing.sync_failure) {
        return Err(SyncError::FolderRoleRefuted);
    }
    if is_foreign_document_create_failure(&existing.sync_failure) {
        return Ok(LocalPromotePreflight::Already(
            LocalDocumentPromoteOutcome::CreateConflict {
                local_id: local_id.to_owned(),
                document_id: planned_document_id,
            },
        ));
    }
    if let Some(existing_remote) =
        find_document_by_server_id(storage, app_kind, &planned_document_id)?
        && existing_remote.local_id != local_id
        && discard_unedited_auto_self_contact_duplicate(
            storage,
            app_kind,
            local_id,
            &existing_remote,
            container_id,
        )?
    {
        return Ok(assigned(
            existing_remote.local_id,
            Some(planned_document_id),
        ));
    }
    Ok(LocalPromotePreflight::Ready {
        planned_document_id,
    })
}

fn build_promote_attempt<S, H, K, R>(
    exec: &mut DefaultSyncLaneExecutor,
    storage: &mut S,
    client: &mut SyncHttpClient<'_, H, K>,
    rng: &mut R,
    held_citations: &mut HeldProjectionCitations,
    doc_spec: &PromoteDocTarget<'_>,
    allow_cached_projection: bool,
) -> Result<Option<PreparedPromoteAttempt>, SyncError>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
    R: RngPort + ?Sized,
{
    let target = NewNoteFolderTarget {
        app_kind: doc_spec.input.app_kind,
        local_id: doc_spec.input.local_id,
        container_id: ContainerId::new(doc_spec.input.container_id),
        may_use_cache: allow_cached_projection,
        now_iso: doc_spec.input.now_iso,
    };
    let Some((folder, used_primed)) =
        folder_for_new_note(exec, storage, client, rng, held_citations, &target)?
    else {
        return Ok(None);
    };
    let mut plan = build_document_create_plan_with_id(
        rng,
        exec.author(),
        doc_spec.input.container_id,
        &folder.target,
        Some(doc_spec.planned_document_id.to_owned()),
        doc_spec.input.now_iso,
    )?;
    let mut sorted_deps = folder.target.dep_hashes.clone();
    sort_stable_by(&mut sorted_deps, |a, b| compare_canonical_strings(a, b));
    sorted_deps.dedup();
    let create_req_bytes = serde_json::to_vec(&plan.request)
        .map_err(|e| SyncError::Protocol(format!("failed to serialize doc create: {e}")))?
        .len();
    let seed = build_initial_seed_update_for_local_doc(
        storage,
        &PureRustBulkCrypto,
        rng,
        &InitialSeedUpdateInput {
            app_kind: doc_spec.input.app_kind,
            local_id: doc_spec.input.local_id,
            organization_id: &folder.target.org_id,
            document_id: &plan.document_id,
            document_dek: &plan.document_dek,
            link_set_manifest_hash: &plan.manifest_hash,
            target_hash: &plan.target_hash,
            dependency_manifest_hashes: &sorted_deps,
            author: exec.author(),
            now_iso: doc_spec.input.now_iso,
            create_request_bytes: create_req_bytes,
            frozen_seed: doc_spec.input.frozen_seed,
        },
    )?;
    if let (Some(s), Some(obj)) = (&seed, plan.request.as_object_mut()) {
        obj.insert("initialSync".to_owned(), s.to_initial_sync_json());
    }
    let served_str = serde_json::to_string(&plan.served_bundle)
        .map_err(|e| SyncError::Protocol(format!("failed to serialize doc served bundle: {e}")))?;
    Ok(Some(PreparedPromoteAttempt {
        folder,
        used_primed,
        plan,
        seed,
        served_str,
    }))
}

fn finalize_promoted_local_document<S: StoragePort + ?Sized, R: RngPort + ?Sized>(
    exec: &mut DefaultSyncLaneExecutor,
    storage: &mut S,
    rng: &mut R,
    held_citations: &mut HeldProjectionCitations,
    doc_spec: &PromoteDocTarget<'_>,
    prepared: &PreparedPromoteAttempt,
    create_ack: &DocumentCreateAck,
) -> Result<LocalDocumentPromoteOutcome, SyncError> {
    held_citations.insert_served_bundle(prepared.plan.served_bundle.clone());
    let move_intent_id = random_uuid_v4(rng)?;
    let doc_id = &prepared.plan.document_id;
    let committed_doc_id =
        persist_promoted_local_document(storage, doc_spec, prepared, &move_intent_id)?;
    if let Some(s) = &prepared.seed
        && committed_doc_id.as_deref() == Some(doc_id.as_str())
        && create_ack.accepted_seed_update_id.as_deref() == Some(s.update_id.as_str())
    {
        let coords = exec
            .verified_transparency_coords()
            .get_for_doc_epoch(doc_id, 1);
        let seed_attr = s.to_committed_attribution(&create_ack.created_at, coords);
        let settlement = CommittedSeedSettlement::for_seed(
            doc_spec.input.app_kind,
            doc_spec.input.local_id,
            DocumentId::new(doc_id),
            s,
            create_ack.seed_commit_lsn.as_deref(),
            Some(&seed_attr),
            doc_spec.input.now_iso,
        );
        settle_committed_initial_seed_update(storage, &settlement)?;
    }
    if committed_doc_id.as_deref() == Some(doc_id.as_str())
        && let Some(primed) =
            build_primed_doc_projection_from_create(doc_spec.input.container_id, prepared)
    {
        exec.prime_verified_doc_projection(doc_id.clone(), primed);
    }
    Ok(match committed_doc_id {
        Some(doc_id) if doc_id == prepared.plan.document_id => {
            LocalDocumentPromoteOutcome::Created {
                local_id: doc_spec.input.local_id.to_owned(),
                document_id: doc_id,
            }
        }
        other => LocalDocumentPromoteOutcome::AlreadyAssigned {
            local_id: doc_spec.input.local_id.to_owned(),
            document_id: other,
        },
    })
}

/// Parameters for [`DefaultSyncLaneExecutor::promote_local_document_in_container`].
#[derive(Clone, Copy)]
pub(in crate::sync) struct PromoteLocalDocumentInput<'a> {
    pub(in crate::sync) app_kind: &'a str,
    pub(in crate::sync) local_id: &'a str,
    pub(in crate::sync) container_id: &'a str,
    pub(in crate::sync) frozen_seed: Option<FrozenSeedOverride<'a>>,
    pub(in crate::sync) now_iso: &'a str,
}

impl DefaultSyncLaneExecutor {
    /// Promotes an existing local-only document (`documents.document_id IS NULL`)
    /// into `input.container_id` via `POST /documents` using `recovery_document_id`
    /// or `derive_stable_document_id(input.local_id)`.
    pub(in crate::sync) fn promote_local_document_in_container<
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
        input: PromoteLocalDocumentInput<'_>,
    ) -> Result<LocalDocumentPromoteOutcome, SyncError> {
        let (kind, lid, cid) = (input.app_kind, input.local_id, input.container_id);
        let planned_document_id = match prepare_local_doc_promotion(storage, kind, lid, cid)? {
            LocalPromotePreflight::Already(outcome) => return Ok(outcome),
            LocalPromotePreflight::Ready {
                planned_document_id,
            } => planned_document_id,
        };
        let doc_spec = PromoteDocTarget {
            input,
            planned_document_id: &planned_document_id,
        };

        let mut attempt = 0_u8;
        let (prepared, create_ack) = loop {
            let Some(prepared) = build_promote_attempt(
                self,
                storage,
                client,
                rng,
                held_citations,
                &doc_spec,
                attempt == 0,
            )?
            else {
                return Ok(LocalDocumentPromoteOutcome::Held);
            };
            record_document_create_target(storage, kind, lid, cid)?;
            match create_document_on_server(
                storage,
                client,
                &prepared.plan.request,
                &DocumentCreatePlanExpectation {
                    expected_document_id: &prepared.plan.document_id,
                    expected_content_key_epoch: 1,
                    expected_bundle_digest: &prepared.plan.bundle_digest,
                    expected_event_hash: &prepared.plan.event_hash,
                    expected_manifest_hash: &prepared.plan.manifest_hash,
                    expected_target_hash: &prepared.plan.target_hash,
                    expected_seed_update_id: prepared.seed.as_ref().map(|s| s.update_id.as_str()),
                },
                None,
            ) {
                Ok(ack) => {
                    self.merge_transparency_coords(client.transparency_coords());
                    break (prepared, ack);
                }
                Err(SyncError::HttpStatus(http))
                    if http.status == 409
                        && http.code.as_deref() == Some("document_manifest_already_exists") =>
                {
                    return self.adopt_conflicted_document_manifest(
                        storage,
                        client,
                        rng,
                        held_citations,
                        &AdoptConflictedDocInput {
                            app_kind: kind,
                            local_id: lid,
                            container_id: cid,
                            expected_org_id: &prepared.folder.target.org_id,
                            document_id: &prepared.plan.document_id,
                            now_iso: input.now_iso,
                        },
                    );
                }
                Err(SyncError::HttpStatus(http))
                    if http.status == 409 && prepared.used_primed && attempt == 0 =>
                {
                    self.remove_verified_container_projection(cid);
                    attempt = 1;
                }
                Err(err) => return Err(err),
            }
        };

        finalize_promoted_local_document(
            self,
            storage,
            rng,
            held_citations,
            &doc_spec,
            &prepared,
            &create_ack,
        )
    }
}

fn persist_promoted_local_document<S: StoragePort + ?Sized>(
    storage: &mut S,
    doc_spec: &PromoteDocTarget<'_>,
    prepared: &PreparedPromoteAttempt,
    move_intent_id: &str,
) -> Result<Option<String>, SyncError> {
    let org_id = prepared.folder.target.org_id.as_str();
    let document_id = prepared.plan.document_id.as_str();
    let manifest_hash = prepared.plan.manifest_hash.as_str();
    let now_iso = doc_spec.input.now_iso;
    let mut final_doc_id: Option<String> = None;
    run_in_savepoint(storage, "persist_promoted_local_doc", |tx| {
        let Some(mut live) = get_document(tx, doc_spec.input.app_kind, doc_spec.input.local_id)?
        else {
            return Ok(());
        };
        if let Some(existing_doc_id) = live.document_id {
            final_doc_id = Some(existing_doc_id);
            return Ok(());
        }
        let _ = advance_access_manifest_checkpoint(
            tx,
            &AccessManifestCheckpoint {
                object_kind: "document".to_owned(),
                organization_id: org_id.to_owned(),
                object_id: document_id.to_owned(),
                epoch: 1,
                manifest_hash: manifest_hash.to_owned(),
                updated_at: now_iso.to_owned(),
            },
        )?;
        write_verified_manifest_bundles(
            tx,
            &[VerifiedAccessManifestBundle {
                manifest_hash: manifest_hash.to_owned(),
                organization_id: org_id.to_owned(),
                object_kind: "document".to_owned(),
                object_id: document_id.to_owned(),
                epoch: 1,
                bundle_json: prepared.served_str.clone(),
                bundle_digest: prepared.plan.bundle_digest.clone(),
                verified_at: now_iso.to_owned(),
            }],
            now_iso,
        )?;
        let event = extract_access_event_from_bundle(
            &prepared.plan.served_bundle,
            VerifiedAccessObjectKind::Document,
        );
        record_verified_access_event(tx, event)?;
        live.restored_from_backup = false;
        live.document_id = Some(document_id.to_owned());
        live.access_epoch = 1;
        live.access_state_hash = Some(manifest_hash.to_owned());
        prepared
            .folder
            .effective_access
            .clone_into(&mut live.effective_access_level);
        live.sync_failure = DocumentSyncFailure::None;
        now_iso.clone_into(&mut live.updated_at);
        let (kind, lid, cid) = (
            doc_spec.input.app_kind,
            doc_spec.input.local_id,
            doc_spec.input.container_id,
        );
        let server_linked = vec![cid.to_owned()];
        let local_move_target = resolve_local_move_target(tx, lid, cid, &server_linked, false)?;
        let _ = discard_unedited_discovery_shell(tx, kind, lid, document_id)?;
        let _ = upsert_document(tx, &live)?;
        clear_document_create_targets(tx, kind, lid)?;
        apply_adopted_links_and_optional_move(
            tx,
            &AdoptedLinksSpec {
                local_id: lid,
                document_id,
                org_id,
                birth_linked: &server_linked,
                server_linked: &server_linked,
                local_move_target: local_move_target.as_deref(),
                move_intent_id,
                now_iso,
            },
        )?;
        final_doc_id = Some(document_id.to_owned());
        Ok(())
    })?;
    Ok(final_doc_id)
}
