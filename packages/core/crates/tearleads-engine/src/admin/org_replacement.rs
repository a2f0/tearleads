//! Purged personal-organization replacement authorization signing, verification,
//! and atomic founder + genesis policy checkpoint pinning.

use serde_json::Value;
use tearleads_client::ports::{ClockPort, HttpPort, RngPort, StoragePort};
use tearleads_client::repos::checkpoints::{
    advance_principal_policy_checkpoint, pin_principal_policy_owner,
};
use tearleads_client::repos::identity_pins::get_trusted_user_identity_pin;
use tearleads_client::repos::org_anchors::{OrganizationFounderPin, pin_organization_founder};
use tearleads_client::repos::run_in_savepoint;
use tearleads_core::canonical::{ArtifactSigner, parse_artifact_signer};
use tearleads_core::hash::sha256_bytes;
use tearleads_core::keying::base64::{decode_canonical_base64, encode_canonical_base64};
use tearleads_core::keying::device::progress::HeldSigningKey;
use tearleads_core::keying::principal::{
    organization_replacement_frame, verify_organization_replacement,
};
use tearleads_core::keying::{Obligations, read_artifact};
use tearleads_core::pqc::ml_dsa87_sign;
use zeroize::Zeroizing;

use super::http::AdminHttpClient;
use super::org_create::CreateOrganizationResponse;
use super::wire::{req_non_empty_str, req_obj};
use crate::sync::device_chain_history::fetch_and_verify_staged_device_chain_history;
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
        crate::json_obj! {
                    "replacesOrganizationId": &self.replaces_organization_id,
                    "organizationId": &self.organization_id,
                    "rootContainerId": &self.root_container_id,
                    "userId": &self.user_id,
                    "organizationStateHash": &self.organization_state_hash,
                    "adminGroupId": &self.admin_group_id,
                    "adminGroupStateHash": &self.admin_group_state_hash,
                    "memberGroupId": &self.member_group_id,
                    "memberGroupStateHash": &self.member_group_state_hash,
                    "rootManifestHash": &self.root_manifest_hash,
                    "rootMetadataDocumentId": &self.root_metadata_document_id,
                    "signerDeviceId": &self.signer_device_id,
                    "signerKeyFingerprint": &self.signer_key_fingerprint,
                    "signature": &self.signature,
        }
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
        return Err(SyncError::protocol(
            "organization replacement must name a fresh destination organizationId",
        ));
    }
    let expected_fp = hex_lower(&sha256_bytes(signing_public_key));
    if unsigned.signer_key_fingerprint != expected_fp {
        return Err(SyncError::crypto(
            "replacement signerKeyFingerprint does not match signing_public_key",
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
        SyncError::protocol("organization replacement response missing replacementAuthorization")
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
        return Err(SyncError::protocol(
            "organization replacement response does not match its signed authorization",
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

/// Resolves the authorized ML-DSA-87 public key for a replacement response:
/// matches `local_signer_pk`, then the locally pinned root signing key, and
/// finally resolves a peer enrolled device signer via the user's verified
/// device chain history (multi-device replacement adoption).
pub(super) fn resolve_replacement_verifier_key<S, H, K>(
    storage: &mut S,
    client: &mut AdminHttpClient<'_, H, K>,
    user_id: &str,
    response: &CreateOrganizationResponse,
    local_signer_pk: &[u8],
    now_iso: &str,
) -> Result<Vec<u8>, SyncError>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
{
    let Some(auth) = response.replacement_authorization.as_ref() else {
        return Ok(local_signer_pk.to_vec());
    };
    if !local_signer_pk.is_empty()
        && hex_lower(&sha256_bytes(local_signer_pk)) == auth.signer_key_fingerprint
    {
        return Ok(local_signer_pk.to_vec());
    }
    let api_origin = client.as_sync_client().api_origin().to_owned();
    let Some(pin) = get_trusted_user_identity_pin(storage, &api_origin, user_id)? else {
        if local_signer_pk.is_empty() {
            return Err(SyncError::protocol(
                "organization replacement verification requires an authorized signer public key",
            ));
        }
        return Ok(local_signer_pk.to_vec());
    };
    let root_sig_pk = decode_canonical_base64(&pin.signing_public_key)
        .ok_or_else(|| SyncError::crypto("stored root signingPublicKey is not canonical base64"))?;
    let root_rec_pk = decode_canonical_base64(&pin.encapsulation_public_key).ok_or_else(|| {
        SyncError::crypto("stored root encapsulationPublicKey is not canonical base64")
    })?;
    if hex_lower(&sha256_bytes(&root_sig_pk)) == auth.signer_key_fingerprint
        && (auth.signer_device_id == "root" || auth.signer_device_id.starts_with("signing-key:"))
    {
        return Ok(root_sig_pk);
    }
    if let ArtifactSigner::Device {
        device_id,
        state_hash,
    } = parse_artifact_signer(&auth.signer_device_id)
        && let Some(staged) = fetch_and_verify_staged_device_chain_history(
            storage,
            client.as_sync_client_mut(),
            user_id,
            &root_sig_pk,
            &root_rec_pk,
            now_iso,
        )?
        && staged
            .history
            .resolve_signer(state_hash, device_id, &auth.signer_key_fingerprint)
            .is_ok()
        && let Some(HeldSigningKey::Bytes(pk)) = staged
            .chain
            .devices
            .iter()
            .find(|d| {
                d.device_id == device_id && d.signing_key_fingerprint == auth.signer_key_fingerprint
            })
            .map(|d| &d.signing_public_key)
        && hex_lower(&sha256_bytes(pk)) == auth.signer_key_fingerprint
    {
        return Ok(pk.clone());
    }
    if local_signer_pk.is_empty() {
        return Err(SyncError::protocol(
            "organization replacement verification requires an authorized signer public key",
        ));
    }
    Ok(local_signer_pk.to_vec())
}
