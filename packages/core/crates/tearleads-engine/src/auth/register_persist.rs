//! Atomic SQLite checkpoint, device-enrollment, principal-policy, container,
//! and document persistence after `POST /auth/register` succeeds.

use std::collections::BTreeSet;

use tearleads_client::ports::StoragePort;
use tearleads_client::repos::checkpoints::{
    AccessManifestCheckpoint, advance_access_manifest_checkpoint,
    advance_principal_policy_checkpoint, pin_principal_policy_owner,
};
use tearleads_client::repos::containers::{ContainerRecord, upsert_container};
use tearleads_client::repos::device_enrollments::{
    DeviceEnrollmentStatus, save_user_device_enrollment,
};
use tearleads_client::repos::documents::{DocumentRecord, DocumentSyncFailure, upsert_document};
use tearleads_client::repos::identity_pins::{
    UserDeviceChainCheckpoint, advance_user_device_chain_checkpoint,
};
use tearleads_client::repos::principal_policy::{
    PrincipalPolicyBundle, save_current_principal_policy_bundle,
};
use tearleads_client::repos::run_in_savepoint;
use tearleads_client::repos::verdicts::record_committed_seed_progress;

use super::device_enrollment::{RootKeyMaterial, build_enrollment_row, self_pin_root_identity};
use super::device_keys::{AuthoredDeviceStateBundle, GeneratedDeviceKeys};
use super::register_containers::BuiltContainerPlan;
use super::register_documents::BuiltSeededDocument;
use super::register_policies::BuiltPrincipalPolicy;
use crate::sync::SyncError;
use crate::sync::document_pull::DOCUMENT_VERDICT_JUDGE;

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
    pub(super) device_keys: &'a GeneratedDeviceKeys,
    pub(super) genesis_device_bundle: &'a AuthoredDeviceStateBundle,
    pub(super) user_epoch1_secret: &'a [u8; 32],
    pub(super) policies: &'a [&'a BuiltPrincipalPolicy],
    pub(super) containers: &'a [SeededContainerPersistence<'a>],
    pub(super) profile_docs: &'a [SeededProfileDocPersistence<'a>],
    pub(super) committed_update_ids: &'a BTreeSet<String>,
    pub(super) commit_lsn: Option<&'a str>,
    pub(super) now_iso: &'a str,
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
    let _ = self_pin_root_identity(
        tx,
        input.api_origin,
        input.user_id,
        &input.root_keys.signing_public_key,
        &input.root_keys.recovery_public_key,
        input.now_iso,
    )?;

    let _ = advance_user_device_chain_checkpoint(
        tx,
        &UserDeviceChainCheckpoint {
            identity_trust_domain: input.api_origin.to_owned(),
            user_id: input.user_id.to_owned(),
            root_signing_key_fingerprint: input
                .genesis_device_bundle
                .head_state
                .root_signing_key_fingerprint
                .clone(),
            root_recovery_key_fingerprint: input
                .genesis_device_bundle
                .head_state
                .root_recovery_key_fingerprint
                .clone(),
            version: i64::from(input.genesis_device_bundle.version),
            state_hash: input.genesis_device_bundle.state_hash.clone(),
            updated_at: input.now_iso.to_owned(),
        },
    )?;

    let enrollment_row = build_enrollment_row(
        input.api_origin,
        input.user_id,
        DeviceEnrollmentStatus::Enrolled,
        input.device_keys,
        &[*input.user_epoch1_secret],
        i64::from(input.genesis_device_bundle.version),
        &input.genesis_device_bundle.state_hash,
        input.now_iso,
    )?;
    let _ = save_user_device_enrollment(tx, &enrollment_row, false)?;

    persist_principal_policies(tx, input)?;
    persist_containers(tx, input)?;
    persist_profile_documents(tx, input)?;
    Ok(())
}

fn persist_principal_policies<S: StoragePort + ?Sized>(
    tx: &mut S,
    input: &RegistrationPersistInput<'_>,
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
    }
    Ok(())
}

fn persist_containers<S: StoragePort + ?Sized>(
    tx: &mut S,
    input: &RegistrationPersistInput<'_>,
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
    Ok(())
}

fn persist_profile_documents<S: StoragePort + ?Sized>(
    tx: &mut S,
    input: &RegistrationPersistInput<'_>,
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
    }
    Ok(())
}

fn persist_seeded_doc_row<S: StoragePort + ?Sized>(
    tx: &mut S,
    app_kind: &str,
    local_id: &str,
    doc: &BuiltSeededDocument,
    committed_update_ids: &BTreeSet<String>,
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
