//! Atomic SQLite checkpoint, device-enrollment, principal-policy, container,
//! and document persistence after `POST /auth/register` succeeds.

use tearleads_client::ports::{SqlQuery, SqlValue, StoragePort};
use tearleads_client::repos::checkpoints::{
    AccessManifestCheckpoint, advance_access_manifest_checkpoint,
};
use tearleads_client::repos::container_attribution::{
    VerifiedAccessObjectKind, record_container_verified_attribution,
};
use tearleads_client::repos::containers::{
    ContainerRecord, upsert_container, upsert_verified_session_root,
};
use tearleads_client::repos::documents::{
    DocumentRecord, DocumentSyncFailure, replace_document_container_links, upsert_document,
};
use tearleads_client::repos::history::{DocumentHistoryCheckpoint, save_history_checkpoint_cas};
use tearleads_client::repos::run_in_savepoint;
use tearleads_client::repos::verdicts::record_committed_seed_progress;
use tearleads_core::canonical::StringSet;
use tearleads_core::keying::base64::encode_canonical_base64;

use super::device_enrollment::{
    AuthoredGenesisDevice, RootKeyMaterial, persist_genesis_device_enrollment,
};
use super::register_containers::BuiltContainerPlan;
use super::register_documents::BuiltSeededDocument;
use super::register_policies::{BuiltPrincipalPolicy, persist_founding_principal_policies};
use crate::admin::org_read_model::apply_provisioned_read_model_snapshot;
use crate::crdt::create_document;
use crate::materializer::{DocumentMaterializationInput, materialize_document_projections};
use crate::sync::SyncError;
use crate::sync::document_pull::DOCUMENT_VERDICT_JUDGE;
use crate::sync::local_root_reconcile::organization_root;
use crate::sync::provenance::access_records::{RawAccessEventRef, extract_access_event_from_raw};
use crate::sync::session_root::proof::record_personal_root_proof_from_event_and_body;

pub(super) struct SeededContainerPersistence<'a> {
    pub(super) plan: &'a BuiltContainerPlan,
    pub(super) display_name: &'a str,
    pub(super) icon: Option<&'a str>,
    pub(super) metadata_doc: &'a BuiltSeededDocument,
}

pub(super) struct SeededProfileDocPersistence<'a> {
    pub(super) local_id: &'a str,
    pub(super) doc: &'a BuiltSeededDocument,
}

pub(super) struct RegistrationPersistInput<'a> {
    pub(super) api_origin: &'a str,
    pub(super) user_id: &'a str,
    pub(super) organization_id: &'a str,
    pub(super) root_keys: &'a RootKeyMaterial,
    pub(super) genesis_device: &'a AuthoredGenesisDevice,
    pub(super) policies: &'a [&'a BuiltPrincipalPolicy],
    pub(super) containers: &'a [SeededContainerPersistence<'a>],
    pub(super) profile_docs: &'a [SeededProfileDocPersistence<'a>],
    pub(super) committed_update_ids: &'a StringSet,
    pub(super) commit_lsn: Option<&'a str>,
    pub(super) read_model: Option<&'a serde_json::Value>,
    pub(super) now_iso: &'a str,
}

pub(super) struct OrgBootstrapPersistInput<'a> {
    /// The user who signed the organization into being on this install.
    pub(super) founder_user_id: &'a str,
    pub(super) organization_id: &'a str,
    /// Root signing public key when the personal root was signed directly by
    /// the user's root key (at registration), persisted into `personal_root_proofs`.
    pub(super) root_signing_public_key: Option<&'a [u8]>,
    pub(super) policies: &'a [&'a BuiltPrincipalPolicy],
    pub(super) containers: &'a [SeededContainerPersistence<'a>],
    pub(super) profile_docs: &'a [SeededProfileDocPersistence<'a>],
    pub(super) committed_update_ids: &'a StringSet,
    pub(super) commit_lsn: Option<&'a str>,
    pub(super) read_model: Option<&'a serde_json::Value>,
    pub(super) now_iso: &'a str,
    pub(super) adopt_local_tree: bool,
}

fn run_bootstrap_savepoint<S: StoragePort + ?Sized>(
    storage: &mut S,
    name: &str,
    abort_msg: &str,
    f: impl FnOnce(&mut S) -> Result<(), SyncError>,
) -> Result<(), SyncError> {
    let mut inner_err: Option<SyncError> = None;
    let sp_res = run_in_savepoint(storage, name, |tx| {
        if let Err(err) = f(tx) {
            inner_err = Some(err);
            return Err(tearleads_client::repos::RepoError::Conflict(
                abort_msg.to_owned(),
            ));
        }
        Ok(())
    });
    if let Some(err) = inner_err {
        return Err(err);
    }
    sp_res?;
    Ok(())
}

/// Atomically persists the verified organization bootstrap rows inside a
/// single SQLite `SAVEPOINT` for `POST /organizations`.
pub(super) fn persist_organization_bootstrap<S: StoragePort + ?Sized>(
    storage: &mut S,
    input: &OrgBootstrapPersistInput<'_>,
) -> Result<(), SyncError> {
    run_bootstrap_savepoint(
        storage,
        "persist_org_bootstrap",
        "organization bootstrap persistence aborted",
        |tx| persist_organization_bootstrap_rows(tx, input),
    )
}

/// Atomically persists the verified registration bootstrap inside a single
/// SQLite `SAVEPOINT` so partial state can never be observed on failure.
pub(super) fn persist_registration_state<S: StoragePort + ?Sized>(
    storage: &mut S,
    input: &RegistrationPersistInput<'_>,
) -> Result<(), SyncError> {
    run_bootstrap_savepoint(
        storage,
        "persist_registration",
        "registration persistence aborted",
        |tx| persist_inner(tx, input),
    )
}

fn persist_inner<S: StoragePort + ?Sized>(
    tx: &mut S,
    input: &RegistrationPersistInput<'_>,
) -> Result<(), SyncError> {
    let _ = persist_genesis_device_enrollment(
        tx,
        input.api_origin,
        input.user_id,
        input.root_keys,
        input.genesis_device,
        input.now_iso,
    )?;

    persist_organization_bootstrap_rows(
        tx,
        &OrgBootstrapPersistInput {
            founder_user_id: input.user_id,
            organization_id: input.organization_id,
            root_signing_public_key: Some(&input.root_keys.signing_public_key),
            policies: input.policies,
            containers: input.containers,
            profile_docs: input.profile_docs,
            committed_update_ids: input.committed_update_ids,
            commit_lsn: input.commit_lsn,
            read_model: input.read_model,
            now_iso: input.now_iso,
            adopt_local_tree: true,
        },
    )
}

fn persist_organization_bootstrap_rows<S: StoragePort + ?Sized>(
    tx: &mut S,
    input: &OrgBootstrapPersistInput<'_>,
) -> Result<(), SyncError> {
    persist_founding_principal_policies(tx, input.organization_id, input.policies, input.now_iso)?;
    persist_containers(tx, input)?;
    persist_profile_documents(tx, input)?;
    if let Some(rm) = input.read_model {
        let mut keying_err: Option<SyncError> = None;
        let sp_res =
            crate::sync::error::run_best_effort_savepoint(tx, "persist_provisioned_rm", |sp| {
                match apply_provisioned_read_model_snapshot(
                    sp,
                    input.organization_id,
                    input.founder_user_id,
                    rm,
                    input.now_iso,
                ) {
                    Ok(_) => Ok(()),
                    Err(err @ SyncError::Keying(_)) => {
                        keying_err = Some(err);
                        Err(SyncError::Protocol(
                            "provisioned read-model keying refusal".to_owned(),
                        ))
                    }
                    Err(err) => Err(err),
                }
            });
        if let Some(err) = keying_err {
            return Err(err);
        }
        sp_res?;
    }
    Ok(())
}

fn record_bootstrap_container_provenance<S: StoragePort + ?Sized>(
    tx: &mut S,
    organization_id: &str,
    entry: &SeededContainerPersistence<'_>,
) -> Result<(), SyncError> {
    let mut attr_records = Vec::with_capacity(2);
    if let Some(ev) = entry.plan.request_json.get("event")
        && let Some(rec) = extract_access_event_from_raw(&RawAccessEventRef {
            object_kind: VerifiedAccessObjectKind::Container,
            organization_id,
            object_id: &entry.plan.container_id,
            epoch: 1,
            manifest_hash: Some(&entry.plan.manifest_hash),
            event_hash: None,
            event: ev,
            body: entry.plan.request_json.get("body"),
        })
    {
        attr_records.push(rec);
    }
    if let Some(ev) = entry.metadata_doc.base_create_json.get("event")
        && let Some(rec) = extract_access_event_from_raw(&RawAccessEventRef {
            object_kind: VerifiedAccessObjectKind::Document,
            organization_id,
            object_id: &entry.metadata_doc.document_id,
            epoch: 1,
            manifest_hash: Some(&entry.metadata_doc.manifest_hash),
            event_hash: Some(&entry.metadata_doc.event_hash),
            event: ev,
            body: entry.metadata_doc.base_create_json.get("body"),
        })
    {
        attr_records.push(rec);
    }
    record_container_verified_attribution(tx, &attr_records)?;
    Ok(())
}

fn persist_containers<S: StoragePort + ?Sized>(
    tx: &mut S,
    input: &OrgBootstrapPersistInput<'_>,
) -> Result<(), SyncError> {
    for entry in input.containers {
        let _ = advance_access_manifest_checkpoint(
            tx,
            &AccessManifestCheckpoint {
                object_kind: "container".to_owned(),
                organization_id: input.organization_id.to_owned(),
                object_id: entry.plan.container_id.clone(),
                epoch: 1,
                manifest_hash: entry.plan.manifest_hash.clone(),
                updated_at: input.now_iso.to_owned(),
            },
        )?;
        let _ = advance_access_manifest_checkpoint(
            tx,
            &AccessManifestCheckpoint {
                object_kind: "document".to_owned(),
                organization_id: input.organization_id.to_owned(),
                object_id: entry.metadata_doc.document_id.clone(),
                epoch: 1,
                manifest_hash: entry.metadata_doc.manifest_hash.clone(),
                updated_at: input.now_iso.to_owned(),
            },
        )?;
        record_bootstrap_container_provenance(tx, input.organization_id, entry)?;
        upsert_container(
            tx,
            &ContainerRecord {
                id: entry.plan.container_id.clone(),
                organization_id: input.organization_id.to_owned(),
                parent_id: entry.plan.parent_container_id.clone(),
                metadata_document_id: Some(entry.metadata_doc.document_id.clone()),
                system_slot: entry.plan.system_slot.clone(),
                display_name: Some(entry.display_name.to_owned()),
                icon: entry.icon.map(str::to_owned),
                effective_access_level: "admin".to_owned(),
                root_lane_member: entry.plan.parent_container_id.is_none(),
                local_created_at: input.now_iso.to_owned(),
                local_updated_at: input.now_iso.to_owned(),
                server_created_at: Some(input.now_iso.to_owned()),
                server_updated_at: Some(input.now_iso.to_owned()),
            },
        )?;
        persist_seeded_doc_row(
            tx,
            "container-metadata",
            &entry.plan.container_id,
            entry.metadata_doc,
            input.committed_update_ids,
            input.commit_lsn,
            input.now_iso,
        )?;
    }
    // The organization's metadata folder has no parent either, but it has a slot.
    let root = input
        .containers
        .iter()
        .find(|entry| entry.plan.parent_container_id.is_none() && entry.plan.system_slot.is_none());
    if let Some(root) = root {
        // This install has just signed the root itself, so nothing is left to verify.
        upsert_verified_session_root(
            tx,
            &organization_root(
                input.organization_id,
                &root.plan.container_id,
                input.founder_user_id,
            ),
        )?;
        if let Some(root_pk) = input.root_signing_public_key
            && let (Some(event), Some(body)) = (
                root.plan
                    .request_json
                    .get("event")
                    .and_then(serde_json::Value::as_object),
                root.plan
                    .request_json
                    .get("body")
                    .and_then(serde_json::Value::as_object),
            )
        {
            record_personal_root_proof_from_event_and_body(
                tx,
                input.organization_id,
                &root.plan.container_id,
                root_pk,
                event,
                body,
                input.now_iso,
            )?;
        }
    }
    if input.adopt_local_tree
        && let Some(root) = root
    {
        adopt_pre_registration_local_tree(tx, &root.plan.container_id, input.organization_id)?;
    }
    Ok(())
}

fn adopt_pre_registration_local_tree<S: StoragePort + ?Sized>(
    tx: &mut S,
    root_container_id: &str,
    organization_id: &str,
) -> Result<(), SyncError> {
    if organization_id.is_empty() {
        return Ok(());
    }
    let _ = tx.exec(&SqlQuery {
        sql: r#"WITH RECURSIVE tree(id) AS (
                  SELECT ?1
                  UNION ALL
                  SELECT c.id FROM "containers" c
                  JOIN tree t ON c.parent_id = t.id
                  WHERE c.organization_id = '' AND c.server_created_at IS NULL
                )
                UPDATE "containers"
                SET organization_id = ?2
                WHERE organization_id = ''
                  AND server_created_at IS NULL
                  AND id IN (SELECT id FROM tree)"#
            .to_owned(),
        bindings: vec![
            SqlValue::Text(root_container_id.to_owned()),
            SqlValue::Text(organization_id.to_owned()),
        ],
    })?;
    let _ = tx.exec(&SqlQuery {
        sql: r#"UPDATE "document_projection"
                SET organization_id = ?1
                WHERE organization_id = ''
                  AND container_id IN (
                    SELECT id FROM "containers" WHERE organization_id = ?1
                  )"#
        .to_owned(),
        bindings: vec![SqlValue::Text(organization_id.to_owned())],
    })?;
    Ok(())
}

fn persist_profile_documents<S: StoragePort + ?Sized>(
    tx: &mut S,
    input: &OrgBootstrapPersistInput<'_>,
) -> Result<(), SyncError> {
    for profile in input.profile_docs {
        let _ = advance_access_manifest_checkpoint(
            tx,
            &AccessManifestCheckpoint {
                object_kind: "document".to_owned(),
                organization_id: input.organization_id.to_owned(),
                object_id: profile.doc.document_id.clone(),
                epoch: 1,
                manifest_hash: profile.doc.manifest_hash.clone(),
                updated_at: input.now_iso.to_owned(),
            },
        )?;
        persist_seeded_doc_row(
            tx,
            "documents",
            profile.local_id,
            profile.doc,
            input.committed_update_ids,
            input.commit_lsn,
            input.now_iso,
        )?;
        let loro = create_document(profile.local_id.as_bytes())?;
        let _ = loro.import(&profile.doc.initial_update).map_err(|err| {
            SyncError::Protocol(format!("seeded profile Loro import failed: {err}"))
        })?;
        let _ = materialize_document_projections(
            tx,
            &loro,
            &DocumentMaterializationInput {
                local_id: profile.local_id,
                document_id: Some(&profile.doc.document_id),
                container_id: Some(&profile.doc.container_id),
                organization_id: Some(input.organization_id),
                icon: None,
                updated_at: input.now_iso,
            },
        )?;
        replace_document_container_links(
            tx,
            &profile.doc.document_id,
            &[profile.doc.container_id.as_str()],
            input.now_iso,
        )?;
    }
    Ok(())
}

fn persist_seeded_doc_row<S: StoragePort + ?Sized>(
    tx: &mut S,
    app_kind: &str,
    local_id: &str,
    doc: &BuiltSeededDocument,
    committed_update_ids: &StringSet,
    commit_lsn: Option<&str>,
    now_iso: &str,
) -> Result<(), SyncError> {
    let committed_seed = committed_update_ids.contains(&doc.seed_update_id);
    upsert_document(
        tx,
        &DocumentRecord {
            app_kind: app_kind.to_owned(),
            local_id: local_id.to_owned(),
            document_id: Some(doc.document_id.clone()),
            access_epoch: 1,
            access_state_hash: Some(doc.manifest_hash.clone()),
            effective_access_level: "admin".to_owned(),
            last_commit_lsn: commit_lsn.map(str::to_owned),
            pending_base_version: None,
            pull_continuation: None,
            peer_salt: None,
            committed_version: committed_seed.then(|| doc.snapshot_end_version.clone()),
            recovery_generation: 0,
            recovery_document_id: None,
            snapshot_end_version: doc.snapshot_end_version.clone(),
            restored_from_backup: false,
            sync_failure: DocumentSyncFailure::None,
            updated_at: now_iso.to_owned(),
        },
    )?;
    if !doc.initial_update.is_empty() {
        let _ = save_history_checkpoint_cas(
            tx,
            &DocumentHistoryCheckpoint {
                app_kind: app_kind.to_owned(),
                local_id: local_id.to_owned(),
                snapshot: encode_canonical_base64(&doc.initial_update),
                end_version_vector: doc.snapshot_end_version.clone(),
                revision: doc.seed_update_id.clone(),
                updated_at: now_iso.to_owned(),
            },
            None,
        )?;
    }
    if committed_seed {
        record_committed_seed_progress(
            tx,
            app_kind,
            local_id,
            &doc.document_id,
            &doc.seed_update_id,
            &doc.snapshot_end_version,
            DOCUMENT_VERDICT_JUDGE,
        )?;
    }
    Ok(())
}
