//! Document creation (`POST /documents`) for the sync executor.

use loro::LoroDoc;
use serde_json::Value;
use tearleads_client::ports::{ClockPort, HttpPort, RngPort, StoragePort};
use tearleads_client::repos::checkpoints::{
    AccessManifestCheckpoint, advance_access_manifest_checkpoint,
};
use tearleads_client::repos::documents::{
    DocumentRecord, DocumentSyncFailure, replace_document_container_links, upsert_document,
};
use tearleads_client::repos::history::{
    DocumentHistoryUpdate, HistoryUpdateState, append_history_updates,
};
use tearleads_client::repos::run_in_savepoint;
use tearleads_client::repos::verified_manifests::{
    VerifiedAccessManifestBundle, write_verified_manifest_bundles,
};
use tearleads_core::canonical::compare_canonical_strings;
use zeroize::Zeroizing;

use crate::crdt::{encode_base64, encode_version_vector, export_updates_since};
use crate::materializer::{DocumentMaterializationInput, materialize_document_projections};

use crate::sync::SyncError;
use crate::sync::crawl::refuted_roles::fetch_and_verify_destination;
use crate::sync::documents::document_write::{
    DocumentCreatePlanExpectation, create_document_on_server, random_uuid_v4,
};
use crate::sync::folders::folder_key_currency::new_document::{
    FolderForNewDocument, VerifiedTargetContainer, target_for_new_document,
};
use crate::sync::keys::crypto_dek::derive_document_content_key_commitment;
use crate::sync::keys::crypto_dek_wrap::{
    DocumentDekWrapTarget, compute_document_content_key_target_hash,
    sign_document_content_key_bundle, wrap_document_dek_for_container,
};
use crate::sync::mutations::author::{
    AccessEventSignInput, ContainerMutationAuthor, derive_document_link_set_manifest_from_state,
    sign_access_event,
};
use crate::sync::proj::projections_citations::HeldProjectionCitations;
use crate::sync::runner::executor::{CreatedDocumentResult, DefaultSyncLaneExecutor};
use crate::sync::runner::parse::doc_wire::{CreatePlanAssemblyInput, assemble_create_plan_request};
use crate::sync::transport::http::SyncHttpClient;

pub(in crate::sync) struct SignedDocumentCreatePlan {
    pub(in crate::sync) document_id: String,
    pub(in crate::sync) document_dek: Zeroizing<[u8; 32]>,
    pub(in crate::sync) event_hash: String,
    pub(in crate::sync) manifest_hash: String,
    pub(in crate::sync) target_hash: String,
    pub(in crate::sync) bundle_digest: String,
    pub(in crate::sync) served_bundle: Value,
    pub(in crate::sync) request: Value,
}

/// Parameters for [`DefaultSyncLaneExecutor::create_document`].
#[derive(Debug, Clone, Copy)]
pub struct CreateDocumentInContainerInput<'a> {
    /// Local document app kind (e.g. `"documents"`).
    pub app_kind: &'a str,
    /// Local document identifier.
    pub local_id: &'a str,
    /// Target remote container identifier.
    pub container_id: &'a str,
    /// Optional initial Loro document state to queue for sync.
    pub initial_doc: Option<&'a LoroDoc>,
    /// Current UTC ISO-8601 timestamp.
    pub now_iso: &'a str,
}

#[cfg(test)]
impl<'a> CreateDocumentInContainerInput<'a> {
    pub(in crate::sync) const fn for_test_doc(
        local_id: &'a str,
        container_id: &'a str,
        now_iso: &'a str,
    ) -> Self {
        Self {
            app_kind: "documents",
            local_id,
            container_id,
            initial_doc: None,
            now_iso,
        }
    }
}

/// Creates a regular encrypted document linked to `input.container_id` via `POST /documents`,
/// verifying the target container projection, persisting local SQLite state, and
/// optionally queueing initial `LoroDoc` content for sync.
pub(in crate::sync) fn create_document_in_container<S, H, K, R>(
    exec: &mut DefaultSyncLaneExecutor,
    storage: &mut S,
    client: &mut SyncHttpClient<'_, H, K>,
    rng: &mut R,
    held_citations: &mut HeldProjectionCitations,
    input: CreateDocumentInContainerInput<'_>,
) -> Result<CreatedDocumentResult, SyncError>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
    R: RngPort + ?Sized,
{
    let CreateDocumentInContainerInput {
        app_kind,
        local_id,
        container_id,
        initial_doc,
        now_iso,
    } = input;
    let ctr_proj =
        fetch_and_verify_destination(exec, storage, client, held_citations, container_id, now_iso)?;
    let FolderForNewDocument {
        effective_access,
        target,
        ..
    } = target_for_new_document(
        exec,
        storage,
        client,
        rng,
        held_citations,
        ctr_proj,
        now_iso,
    )?;
    let plan = build_document_create_plan_with_id(
        rng,
        exec.author(),
        container_id,
        &target,
        None,
        now_iso,
    )?;
    // Prepare all fallible local payloads BEFORE sending `POST /documents` so only a SQLite
    // write error can occur after server acceptance (and even then, the server already holds
    // epoch-1 DEK wrapped to the folder's KEK, so the next crawl recovers `document_id`).
    let served_str = serde_json::to_string(&plan.served_bundle)
        .map_err(|e| SyncError::Protocol(format!("failed to serialize doc served bundle: {e}")))?;
    let staged_initial = PreparedInitialDoc::prepare(rng, initial_doc)?;
    let ack = create_document_on_server(
        storage,
        client,
        &plan.request,
        &DocumentCreatePlanExpectation {
            expected_document_id: &plan.document_id,
            expected_content_key_epoch: 1,
            expected_bundle_digest: &plan.bundle_digest,
            expected_event_hash: &plan.event_hash,
            expected_manifest_hash: &plan.manifest_hash,
            expected_target_hash: &plan.target_hash,
            expected_seed_update_id: None,
        },
        None,
    )?;
    let attr_record = crate::sync::provenance::access_records::extract_access_event_from_bundle(
        &plan.served_bundle,
        tearleads_client::repos::container_attribution::VerifiedAccessObjectKind::Document,
    );
    held_citations.insert_served_bundle(plan.served_bundle);
    persist_created_document(
        storage,
        &PersistCreatedDocumentInput {
            app_kind,
            local_id,
            container_id,
            org_id: &target.org_id,
            document_id: &plan.document_id,
            manifest_hash: &plan.manifest_hash,
            bundle_digest: &plan.bundle_digest,
            served_str: &served_str,
            attr_record: attr_record.as_ref(),
            effective_access_level: effective_access,
            prepared: &staged_initial,
            initial_doc,
            now_iso,
        },
    )
    .map_err(|err| {
        SyncError::Protocol(format!(
            "server created document {} in container {} (manifest {}, epoch-1 DEK wrapped under container KEK for next crawl) but local persistence failed: {err}",
            plan.document_id, container_id, plan.manifest_hash
        ))
    })?;
    Ok(CreatedDocumentResult {
        ack,
        local_id: local_id.to_owned(),
        document_dek: plan.document_dek,
        organization_id: target.org_id,
        container_id: container_id.to_owned(),
    })
}

pub(in crate::sync) fn build_document_create_plan_with_id<R: RngPort + ?Sized>(
    rng: &mut R,
    author: &ContainerMutationAuthor,
    container_id: &str,
    target: &VerifiedTargetContainer,
    document_id_override: Option<String>,
    now_iso: &str,
) -> Result<SignedDocumentCreatePlan, SyncError> {
    let document_id = match document_id_override {
        Some(id) if !id.is_empty() => id,
        _ => random_uuid_v4(rng)?,
    };
    let mut document_dek = Zeroizing::new([0_u8; 32]);
    rng.fill_bytes(&mut *document_dek)?;
    let commitment = derive_document_content_key_commitment(&document_id, 1, &document_dek)?;
    let env = wrap_document_dek_for_container(
        rng,
        &DocumentDekWrapTarget {
            document_id: &document_id,
            content_key_epoch: 1,
            container_id,
            container_manifest_hash: &target.ctr_mh,
            container_key_epoch_id: &target.ctr_ke_id,
            container_key_epoch: target.ctr_ke,
            container_public_key_b64: target.public_key.for_wrapping()?,
        },
        &document_dek,
    )?;
    let target_hash =
        compute_document_content_key_target_hash(&Value::Array(vec![env.target_ref_json()]))?;
    let body = crate::json_obj! {
        "blobRewraps": crate::json_arr![],
        "eventType": "document.link",
        "containerId": container_id,
        "containerManifestHash": &target.ctr_mh,
    };
    let event_id = random_uuid_v4(rng)?;
    let signed = sign_access_event(
        rng,
        &AccessEventSignInput {
            object_kind: "document",
            object_id: &document_id,
            organization_id: &target.org_id,
            event_type: "document.link",
            previous_manifest_hash: None,
            dependency_manifest_hashes: &target.dep_hashes,
            body: &body,
            event_id: &event_id,
            signed_at: now_iso,
        },
        author,
    )?;
    let derived = derive_document_link_set_manifest_from_state(&crate::json_obj! {
        "version": 1,
        "documentId": &document_id,
        "organizationId": &target.org_id,
        "epoch": 1,
        "previousManifestHash": Value::Null,
        "eventHash": &signed.event_hash,
        "linkedContainerIds": crate::json_arr![container_id],
    })?;
    let mut sorted_deps = target.dep_hashes.clone();
    // Canonical UTF-16 code-unit order matching `compareCanonicalStrings` in
    // `packages/crypto/src/primitives/canonicalOrdering.ts`.
    tearleads_core::canonical::sort_stable_by(&mut sorted_deps, |a, b| {
        compare_canonical_strings(a, b)
    });
    sorted_deps.dedup();
    let signed_bundle = sign_document_content_key_bundle(
        rng,
        &crate::json_obj! {
            "version": 1,
            "documentId": &document_id,
            "organizationId": &target.org_id,
            "linkSetManifestHash": &derived.manifest_hash,
            "openingContainerManifestHashes": crate::json_arr![&target.ctr_mh],
            "authorizingManifestHashes": sorted_deps,
            "contentKeyEpoch": 1,
            "contentKeyCommitment": &commitment,
            "predecessorBridgeHash": Value::Null,
            "sealedKeyringHash": Value::Null,
            "signerUserId": &author.signer_user_id,
            "signerDeviceId": &author.signer_device_id,
            "signerKeyFingerprint": author.signer_key_fingerprint(),
            "signedAt": now_iso,
        },
        &author.signer_secret_key,
    )?;
    let envelope_json = env.to_json();
    assemble_create_plan_request(CreatePlanAssemblyInput {
        document_id,
        document_dek,
        commitment: &commitment,
        target_hash,
        envelope_json: &envelope_json,
        body: &body,
        signed: &signed,
        derived: &derived,
        signed_bundle: &signed_bundle.signed_bundle,
        target_path_refs: &target.target_path_refs,
    })
}

struct PreparedInitialDoc {
    queued_uid: Option<String>,
    initial_bytes: Option<Zeroizing<Vec<u8>>>,
    initial_vv: String,
}

impl PreparedInitialDoc {
    fn prepare<R: RngPort + ?Sized>(
        rng: &mut R,
        initial_doc: Option<&LoroDoc>,
    ) -> Result<Self, SyncError> {
        let queued_uid = initial_doc.map(|_| random_uuid_v4(rng)).transpose()?;
        let initial_bytes = initial_doc
            .map(|d| export_updates_since(d, None).map(Zeroizing::new))
            .transpose()?;
        let initial_vv = initial_doc.map(encode_version_vector).unwrap_or_default();
        Ok(Self {
            queued_uid,
            initial_bytes,
            initial_vv,
        })
    }
}

struct PersistCreatedDocumentInput<'a> {
    app_kind: &'a str,
    local_id: &'a str,
    container_id: &'a str,
    org_id: &'a str,
    document_id: &'a str,
    manifest_hash: &'a str,
    bundle_digest: &'a str,
    served_str: &'a str,
    attr_record: Option<
        &'a tearleads_client::repos::container_attribution::VerifiedAccessEventAttributionRecord,
    >,
    effective_access_level: &'a str,
    prepared: &'a PreparedInitialDoc,
    initial_doc: Option<&'a LoroDoc>,
    now_iso: &'a str,
}

fn persist_created_document<S: StoragePort + ?Sized>(
    storage: &mut S,
    input: &PersistCreatedDocumentInput<'_>,
) -> Result<(), SyncError> {
    run_in_savepoint(storage, "persist_created_doc", |tx| {
        let _ = advance_access_manifest_checkpoint(
            tx,
            &AccessManifestCheckpoint {
                object_kind: "document".to_owned(),
                organization_id: input.org_id.to_owned(),
                object_id: input.document_id.to_owned(),
                epoch: 1,
                manifest_hash: input.manifest_hash.to_owned(),
                updated_at: input.now_iso.to_owned(),
            },
        )?;
        if let Some(rec) = input.attr_record {
            tearleads_client::repos::container_attribution::record_container_verified_attribution(
                tx,
                std::slice::from_ref(rec),
            )?;
        }
        write_verified_manifest_bundles(
            tx,
            &[VerifiedAccessManifestBundle {
                manifest_hash: input.manifest_hash.to_owned(),
                organization_id: input.org_id.to_owned(),
                object_kind: "document".to_owned(),
                object_id: input.document_id.to_owned(),
                epoch: 1,
                bundle_json: input.served_str.to_owned(),
                bundle_digest: input.bundle_digest.to_owned(),
                verified_at: input.now_iso.to_owned(),
            }],
            input.now_iso,
        )?;
        let _ = upsert_document(
            tx,
            &DocumentRecord {
                app_kind: input.app_kind.to_owned(),
                local_id: input.local_id.to_owned(),
                document_id: Some(input.document_id.to_owned()),
                access_epoch: 1,
                access_state_hash: Some(input.manifest_hash.to_owned()),
                effective_access_level: input.effective_access_level.to_owned(),
                last_commit_lsn: None,
                pending_base_version: None,
                pull_continuation: None,
                peer_salt: None,
                committed_version: None,
                recovery_generation: 0,
                recovery_document_id: None,
                snapshot_end_version: input.prepared.initial_vv.clone(),
                restored_from_backup: false,
                sync_failure: DocumentSyncFailure::None,
                updated_at: input.now_iso.to_owned(),
            },
        )?;
        replace_document_container_links(
            tx,
            input.document_id,
            &[input.container_id],
            input.now_iso,
        )?;
        if let (Some(uid), Some(bytes), Some(doc)) = (
            input.prepared.queued_uid.as_deref(),
            input.prepared.initial_bytes.as_deref(),
            input.initial_doc,
        ) {
            append_history_updates(
                tx,
                &[DocumentHistoryUpdate {
                    id: format!("local:{uid}"),
                    app_kind: input.app_kind.to_owned(),
                    local_id: input.local_id.to_owned(),
                    update_data: encode_base64(bytes),
                    created_at: input.now_iso.to_owned(),
                    state: HistoryUpdateState::QueuedLocal {
                        update_id: uid.to_owned(),
                        rekey_count: 0,
                        partial: None,
                    },
                }],
            )?;
            let _ = materialize_document_projections(
                tx,
                doc,
                &DocumentMaterializationInput {
                    local_id: input.local_id,
                    document_id: Some(input.document_id),
                    container_id: Some(input.container_id),
                    organization_id: Some(input.org_id),
                    icon: None,
                    updated_at: input.now_iso,
                },
            )?;
        }
        Ok(())
    })?;
    Ok(())
}

impl DefaultSyncLaneExecutor {
    /// Reads and cryptographically verifies a document's access projection and
    /// active attachment bindings, persisting verified `attachment.bind`
    /// provenance rows without downloading encrypted blob payloads.
    ///
    /// # Errors
    /// Returns [`SyncError`] on HTTP, protocol, cryptographic, or SQLite failure.
    pub fn read_document_access<S, H, C, K, R>(
        &mut self,
        storage: &mut S,
        client: &mut SyncHttpClient<'_, H, K>,
        crypto: &C,
        rng: &mut R,
        held_citations: &mut HeldProjectionCitations,
        (document_id, now_iso): (&str, &str),
    ) -> Result<serde_json::Value, SyncError>
    where
        S: StoragePort + ?Sized,
        H: HttpPort + ?Sized,
        C: tearleads_client::ports::BulkCryptoPort + ?Sized,
        K: ClockPort + ?Sized,
        R: RngPort + ?Sized,
    {
        let mut machine =
            crate::sync::current_folder::document_access::ReadDocumentAccessStepMachine::new(
                document_id.to_owned(),
            );
        let mut ports = crate::sync::transport::lane_ports::SyncLanePorts::new(
            storage,
            client,
            crypto,
            rng,
            held_citations,
        );
        crate::sync::steps::step_http::run_step_machine_blocking(
            self,
            &mut ports,
            now_iso,
            |d, i| machine.step(d, i),
        )
    }
}
