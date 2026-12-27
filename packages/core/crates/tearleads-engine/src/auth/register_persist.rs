//! Atomic SQLite checkpoint, device-enrollment, principal-policy, container,
//! and document persistence after `POST /auth/register` succeeds.

use tearleads_client::ports::{SqlQuery, SqlValue, StoragePort};
use tearleads_client::repos::checkpoints::{
    AccessManifestCheckpoint, advance_access_manifest_checkpoint,
    advance_principal_policy_checkpoint, pin_principal_policy_owner,
};
use tearleads_client::repos::containers::{
    ContainerRecord, upsert_container, upsert_verified_session_root,
};
use tearleads_client::repos::documents::{
    DocumentRecord, DocumentSyncFailure, replace_document_container_links, upsert_document,
};
use tearleads_client::repos::history::{DocumentHistoryCheckpoint, save_history_checkpoint_cas};
use tearleads_client::repos::principal_policy::{
    PrincipalPolicyBundle, save_current_principal_policy_bundle,
};
use tearleads_client::repos::run_in_savepoint;
use tearleads_client::repos::verdicts::record_committed_seed_progress;
use tearleads_core::canonical::StringSet;
use tearleads_core::keying::base64::encode_canonical_base64;

use super::device_enrollment::{
    AuthoredGenesisDevice, RootKeyMaterial, persist_genesis_device_enrollment,
};
use super::register_containers::BuiltContainerPlan;
use super::register_documents::BuiltSeededDocument;
use super::register_policies::BuiltPrincipalPolicy;
use crate::admin::policy_history::{
    PersistPolicyHistoryIndexInput, persist_verified_policy_history_index,
};
use crate::crdt::create_document;
use crate::materializer::{DocumentMaterializationInput, materialize_document_projections};
use crate::sync::SyncError;
use crate::sync::document_pull::DOCUMENT_VERDICT_JUDGE;
use crate::sync::local_root_reconcile::organization_root;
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
    pub(super) now_iso: &'a str,
    pub(super) adopt_local_tree: bool,
}

/// Atomically persists the verified organization bootstrap rows (policies,
/// containers, metadata/profile documents, history checkpoints, and projections)
/// inside a single SQLite `SAVEPOINT` for `POST /organizations`.
pub(super) fn persist_organization_bootstrap<S: StoragePort + ?Sized>(
    storage: &mut S,
    input: &OrgBootstrapPersistInput<'_>,
) -> Result<(), SyncError> {
    let mut inner_err: Option<SyncError> = None;
    let sp_res = run_in_savepoint(storage, "persist_org_bootstrap", |tx| {
        if let Err(err) = persist_organization_bootstrap_rows(tx, input) {
            inner_err = Some(err);
            return Err(tearleads_client::repos::RepoError::Conflict(
                "organization bootstrap persistence aborted".to_owned(),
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

/// Atomically persists the verified registration bootstrap inside a single
/// SQLite `SAVEPOINT` so partial state can never be observed on failure.
pub(super) fn persist_registration_state<S: StoragePort + ?Sized>(
    storage: &mut S,
    input: &RegistrationPersistInput<'_>,
) -> Result<(), SyncError> {
    let mut inner_err: Option<SyncError> = None;
    let sp_res = run_in_savepoint(storage, "persist_registration", |tx| {
        if let Err(err) = persist_inner(tx, input) {
            inner_err = Some(err);
            return Err(tearleads_client::repos::RepoError::Conflict(
                "registration persistence aborted".to_owned(),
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
            now_iso: input.now_iso,
            adopt_local_tree: true,
        },
    )
}

fn persist_organization_bootstrap_rows<S: StoragePort + ?Sized>(
    tx: &mut S,
    input: &OrgBootstrapPersistInput<'_>,
) -> Result<(), SyncError> {
    persist_principal_policies(tx, input)?;
    persist_containers(tx, input)?;
    persist_profile_documents(tx, input)?;
    Ok(())
}

fn persist_principal_policies<S: StoragePort + ?Sized>(
    tx: &mut S,
    input: &OrgBootstrapPersistInput<'_>,
) -> Result<(), SyncError> {
    for policy in input.policies {
        let _ = pin_principal_policy_owner(
            tx,
            &policy.principal_type,
            &policy.principal_id,
            input.organization_id,
        )?;
        let _ = advance_principal_policy_checkpoint(
            tx,
            &policy.principal_type,
            &policy.principal_id,
            input.organization_id,
            1,
            &policy.state_hash,
            input.now_iso,
        )?;
        let bundle = PrincipalPolicyBundle {
            principal_type: policy.principal_type.clone(),
            principal_id: policy.principal_id.clone(),
            state_hash: policy.state_hash.clone(),
            is_current: true,
            identity_bundle_format: 1,
            current_state_json: to_json_str(&policy.state_json)?,
            current_payload_json: to_json_str(&policy.payload_json)?,
            current_projection_json: to_json_str(&policy.projection_json)?,
            current_grants_json: to_json_str(&policy.grants_json)?,
            current_member_envelopes_json: to_json_str(&policy.member_envelopes_json)?,
            previous_states_json: "[]".to_owned(),
            updated_at: input.now_iso.to_owned(),
        };
        let _ = save_current_principal_policy_bundle(
            tx,
            &bundle,
            1,
            None,
            Some((1, policy.state_hash.as_str())),
            &[],
        )?;
        let entry = crate::json_obj! {
            "state": &policy.state_json,
            "projection": &policy.projection_json,
            "grants": &policy.grants_json,
        };
        let current_bundle = crate::json_obj! {
            "currentState": &policy.state_json,
            "currentProjection": &policy.projection_json,
            "currentGrants": &policy.grants_json,
            "currentPayload": &policy.payload_json,
            "currentMemberEnvelopes": &policy.member_envelopes_json,
        };
        let payload_ciphertext = policy
            .payload_json
            .get("ciphertext")
            .and_then(serde_json::Value::as_str);
        persist_verified_policy_history_index(
            tx,
            &PersistPolicyHistoryIndexInput {
                organization_id: input.organization_id,
                principal_type: &policy.principal_type,
                principal_id: &policy.principal_id,
                entries: std::slice::from_ref(&entry),
                current_bundle: Some(&current_bundle),
                current_payload_ciphertext: payload_ciphertext,
                force_full_rewrite: false,
            },
        )?;
    }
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
                root.plan.request_json.get("event"),
                root.plan.request_json.get("body"),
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

fn to_json_str(value: &serde_json::Value) -> Result<String, SyncError> {
    serde_json::to_string(value)
        .map_err(|err| SyncError::Protocol(format!("failed to serialize policy JSON: {err}")))
}
