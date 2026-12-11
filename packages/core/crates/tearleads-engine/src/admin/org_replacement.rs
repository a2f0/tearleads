//! Purged personal-organization replacement authorization signing, verification,
//! and atomic founder + genesis policy checkpoint pinning.

use serde_json::{Value, json};
use tearleads_client::ports::{RngPort, StoragePort};
use tearleads_client::repos::checkpoints::{
    advance_principal_policy_checkpoint, pin_principal_policy_owner,
};
use tearleads_client::repos::org_anchors::{OrganizationFounderPin, pin_organization_founder};
use tearleads_client::repos::run_in_savepoint;
use tearleads_core::hash::sha256_bytes;
use tearleads_core::keying::base64::encode_canonical_base64;
use tearleads_core::keying::principal::{
    organization_replacement_frame, verify_organization_replacement,
};
use tearleads_core::keying::{Obligations, read_artifact};
use tearleads_core::pqc::ml_dsa87_sign;
use zeroize::Zeroizing;

use super::org_create::CreateOrganizationResponse;
use super::wire::{req_non_empty_str, req_obj};
use crate::sync::{SyncError, artifact_from_json, hex_lower, verify_obligations};

/// Identity-signed authorization allowing a fresh personal organization to
/// replace a purged personal organization (`tearleads.organization-replacement.v2`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct OrganizationReplacementAuthorization {
    /// Purged personal organization being replaced.
    pub replaces_organization_id: String,
    /// Fresh replacement organization ID.
    pub organization_id: String,
    /// Fresh replacement root container ID.
    pub root_container_id: String,
    /// Founding user ID.
    pub user_id: String,
    /// Genesis organization policy state hash (version 1).
    pub organization_state_hash: String,
    /// Genesis Admins group ID.
    pub admin_group_id: String,
    /// Genesis Admins group policy state hash (version 1).
    pub admin_group_state_hash: String,
    /// Genesis Members group ID.
    pub member_group_id: String,
    /// Genesis Members group policy state hash (version 1).
    pub member_group_state_hash: String,
    /// Genesis root container manifest hash.
    pub root_manifest_hash: String,
    /// Genesis root container metadata document ID.
    pub root_metadata_document_id: String,
    /// Signer device identifier (`"root"` or `device:<id>:<hash>`).
    pub signer_device_id: String,
    /// Lowercase SHA-256 hex fingerprint of the signing public key.
    pub signer_key_fingerprint: String,
    /// Canonical base64 ML-DSA-87 signature.
    pub signature: String,
}

impl OrganizationReplacementAuthorization {
    /// Encodes as wire JSON matching `OrganizationReplacementAuthorizationSchema`.
    #[must_use]
    pub fn to_json(&self) -> Value {
        json!({
            "replacesOrganizationId": self.replaces_organization_id,
            "organizationId": self.organization_id,
            "rootContainerId": self.root_container_id,
            "userId": self.user_id,
            "organizationStateHash": self.organization_state_hash,
            "adminGroupId": self.admin_group_id,
            "adminGroupStateHash": self.admin_group_state_hash,
            "memberGroupId": self.member_group_id,
            "memberGroupStateHash": self.member_group_state_hash,
            "rootManifestHash": self.root_manifest_hash,
            "rootMetadataDocumentId": self.root_metadata_document_id,
            "signerDeviceId": self.signer_device_id,
            "signerKeyFingerprint": self.signer_key_fingerprint,
            "signature": self.signature,
        })
    }

    /// Parses wire JSON into [`OrganizationReplacementAuthorization`].
    ///
    /// # Errors
    /// Returns [`SyncError::Protocol`] if any required field is absent or malformed.
    pub fn from_json(value: &Value) -> Result<Self, SyncError> {
        let ctx = "replacement_authorization";
        let obj = req_obj(value, ctx)?;
        Ok(Self {
            replaces_organization_id: req_non_empty_str(obj, "replacesOrganizationId", ctx)?,
            organization_id: req_non_empty_str(obj, "organizationId", ctx)?,
            root_container_id: req_non_empty_str(obj, "rootContainerId", ctx)?,
            user_id: req_non_empty_str(obj, "userId", ctx)?,
            organization_state_hash: req_non_empty_str(obj, "organizationStateHash", ctx)?,
            admin_group_id: req_non_empty_str(obj, "adminGroupId", ctx)?,
            admin_group_state_hash: req_non_empty_str(obj, "adminGroupStateHash", ctx)?,
            member_group_id: req_non_empty_str(obj, "memberGroupId", ctx)?,
            member_group_state_hash: req_non_empty_str(obj, "memberGroupStateHash", ctx)?,
            root_manifest_hash: req_non_empty_str(obj, "rootManifestHash", ctx)?,
            root_metadata_document_id: req_non_empty_str(obj, "rootMetadataDocumentId", ctx)?,
            signer_device_id: req_non_empty_str(obj, "signerDeviceId", ctx)?,
            signer_key_fingerprint: req_non_empty_str(obj, "signerKeyFingerprint", ctx)?,
            signature: req_non_empty_str(obj, "signature", ctx)?,
        })
    }
}

/// Signs an [`OrganizationReplacementAuthorization`] using ML-DSA-87 over the
/// canonical `tearleads.organization-replacement.v2` frame.
///
/// # Errors
/// Returns [`SyncError`] if framing fails, the signer keypair is invalid, or RNG fails.
pub fn sign_organization_replacement_authorization<R: RngPort + ?Sized>(
    rng: &mut R,
    unsigned: &OrganizationReplacementAuthorization,
    signing_public_key: &[u8],
    signing_secret_key: &[u8],
) -> Result<OrganizationReplacementAuthorization, SyncError> {
    if unsigned.organization_id == unsigned.replaces_organization_id {
        return Err(SyncError::Protocol(
            "organization replacement must name a fresh destination organizationId".to_owned(),
        ));
    }
    let expected_fp = hex_lower(&sha256_bytes(signing_public_key));
    if unsigned.signer_key_fingerprint != expected_fp {
        return Err(SyncError::Crypto(
            "replacement signerKeyFingerprint does not match signing_public_key".to_owned(),
        ));
    }
    let payload_val = unsigned.to_json();
    let art = artifact_from_json(&payload_val)?;
    let frame = read_artifact(
        Some(&art),
        "replacementAuthorization",
        organization_replacement_frame,
    )??;
    let mut hedge = Zeroizing::new([0_u8; 32]);
    rng.fill_bytes(&mut *hedge)?;
    let sig = ml_dsa87_sign(&frame, signing_secret_key, &*hedge, &[], false)?;
    let mut signed = unsigned.clone();
    signed.signature = encode_canonical_base64(&sig);
    verify_replacement_signature(&signed.to_json(), signing_public_key)?;
    Ok(signed)
}

/// Verifies a `CreateOrganizationResponse`'s `replacementAuthorization` against
/// `signer_public_key` and checks every field binding against the response.
///
/// # Errors
/// Returns [`SyncError`] if missing, signature fails, or any echoed field disagrees.
pub fn verify_organization_replacement_response(
    response: &CreateOrganizationResponse,
    expected_replaces_org_id: &str,
    expected_user_id: &str,
    signer_public_key: &[u8],
) -> Result<OrganizationReplacementAuthorization, SyncError> {
    let auth = response.replacement_authorization.as_ref().ok_or_else(|| {
        SyncError::Protocol(
            "organization replacement response missing replacementAuthorization".to_owned(),
        )
    })?;
    verify_replacement_signature(&auth.to_json(), signer_public_key)?;
    if auth.replaces_organization_id != expected_replaces_org_id
        || auth.user_id != expected_user_id
        || response.user_id != expected_user_id
        || auth.organization_id != response.organization_id
        || auth.root_container_id != response.root_container_id
        || auth.root_manifest_hash != response.root_metadata_access_state_hash
        || auth.root_metadata_document_id != response.root_metadata_document_id
        || response.root_metadata_access_epoch != 1
    {
        return Err(SyncError::Protocol(
            "organization replacement response does not match its signed authorization".to_owned(),
        ));
    }
    Ok(auth.clone())
}

/// Persists durable founder & genesis policy checkpoints for a verified
/// organization replacement atomically inside a `SAVEPOINT`.
///
/// # Errors
/// Returns [`SyncError::Repo`] on equivocation, rollback, or storage failure.
pub fn pin_organization_replacement_checkpoints<S: StoragePort + ?Sized>(
    storage: &mut S,
    auth: &OrganizationReplacementAuthorization,
    now_iso: &str,
) -> Result<(), SyncError> {
    run_in_savepoint(storage, "pin_org_replacement", |tx| {
        let _ = pin_organization_founder(
            tx,
            &OrganizationFounderPin {
                organization_id: auth.organization_id.clone(),
                user_id: auth.user_id.clone(),
                signing_key_fingerprint: auth.signer_key_fingerprint.clone(),
                genesis_state_hash: auth.organization_state_hash.clone(),
            },
        )?;
        for (p_type, p_id, hash) in [
            (
                "organization",
                auth.organization_id.as_str(),
                auth.organization_state_hash.as_str(),
            ),
            (
                "group",
                auth.admin_group_id.as_str(),
                auth.admin_group_state_hash.as_str(),
            ),
            (
                "group",
                auth.member_group_id.as_str(),
                auth.member_group_state_hash.as_str(),
            ),
        ] {
            let _ = pin_principal_policy_owner(tx, p_type, p_id, &auth.organization_id)?;
            let _ = advance_principal_policy_checkpoint(
                tx,
                p_type,
                p_id,
                &auth.organization_id,
                1,
                hash,
                now_iso,
            )?;
        }
        Ok(())
    })?;
    Ok(())
}

fn verify_replacement_signature(
    auth_json: &Value,
    signer_public_key: &[u8],
) -> Result<(), SyncError> {
    let art = artifact_from_json(auth_json)?;
    let mut obligations = Obligations::new();
    let res = read_artifact(Some(&art), "replacementAuthorization", |val| {
        verify_organization_replacement(val, signer_public_key, &mut obligations)
    })?;
    verify_obligations(&obligations)?;
    res?;
    Ok(())
}
