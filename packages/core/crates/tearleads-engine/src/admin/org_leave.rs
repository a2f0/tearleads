//! Signed organization leave requests (`tearleads.organization-leave-request.v3`):
//! authoring, ML-DSA-87 verification, filing, and withdrawal.

use serde_json::Value;
use tearleads_client::ports::{ClockPort, HttpPort, RngPort};
use tearleads_core::hash::sha256_bytes;
use tearleads_core::keying::base64::{decode_canonical_base64, encode_canonical_base64};
use tearleads_core::keying::principal::organization_leave_request_frame;
use tearleads_core::keying::read_artifact;
use tearleads_core::pqc::{ml_dsa87_sign, ml_dsa87_verify};
use zeroize::Zeroizing;

use super::http::AdminHttpClient;
use super::org_grants::{OrganizationMembership, parse_membership};
use super::policy_types::PrincipalSigner;
use super::wire::{req_non_empty_str, req_obj, req_u64};
use crate::sync::{SyncError, artifact_from_json, hex_lower, is_sha256_hex, validate_path_segment};

/// Reserved Members group head pinned inside a signed leave request.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct OrganizationLeaveMembersHead {
    /// Reserved Members group UUID.
    pub principal_id: String,
    /// Policy version (`>= 1`).
    pub version: u64,
    /// Policy key epoch (`>= 1`).
    pub key_epoch: u64,
    /// Policy `stateHash`.
    pub state_hash: String,
    /// Policy `keyFingerprint`.
    pub key_fingerprint: String,
}

/// Member's signed request to leave an organization (`tearleads.organization-leave-request.v3`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct OrganizationLeaveRequest {
    /// Target organization UUID.
    pub organization_id: String,
    /// Leaving user UUID.
    pub user_id: String,
    /// Canonical ISO-8601 timestamp (`YYYY-MM-DDTHH:MM:SS.sssZ`).
    pub requested_at: String,
    /// Reserved Members group head observed by the member.
    pub members_head: OrganizationLeaveMembersHead,
    /// Signing device ID.
    pub signer_device_id: String,
    /// SHA-256 hex fingerprint of the member's signing public key.
    pub signer_key_fingerprint: String,
    /// Canonical base64 ML-DSA-87 signature over `organization_leave_request_frame`.
    pub signature: String,
}

impl OrganizationLeaveRequest {
    /// Serializes to wire JSON matching `OrganizationLeaveRequestSchema`.
    #[must_use]
    pub fn to_json(&self) -> Value {
        crate::json_obj! {
                    "organizationId": &self.organization_id,
                    "userId": &self.user_id,
                    "requestedAt": &self.requested_at,
                    "membersHead": crate::json_obj! {
                        "principalId": &self.members_head.principal_id,
                        "version": self.members_head.version,
                        "keyEpoch": self.members_head.key_epoch,
                        "stateHash": &self.members_head.state_hash,
                        "keyFingerprint": &self.members_head.key_fingerprint,
        },
                    "signerDeviceId": &self.signer_device_id,
                    "signerKeyFingerprint": &self.signer_key_fingerprint,
                    "signature": &self.signature,
        }
    }

    /// Parses a wire `OrganizationLeaveRequest` JSON object.
    ///
    /// # Errors
    /// Returns [`SyncError::Protocol`] if any field is missing or malformed.
    pub fn from_json(value: &Value) -> Result<Self, SyncError> {
        let ctx = "organization_leave_request";
        let obj = req_obj(value, ctx)?;
        let mh_val = obj
            .get("membersHead")
            .ok_or_else(|| SyncError::protocol("leave request missing membersHead"))?;
        let mh = req_obj(mh_val, "organization_leave_request.membersHead")?;
        let fp = req_non_empty_str(obj, "signerKeyFingerprint", ctx)?;
        if !is_sha256_hex(&fp) {
            return Err(SyncError::protocol(
                "leave request signerKeyFingerprint must be 64-hex",
            ));
        }
        let version = req_u64(mh, "version", ctx)?;
        let key_epoch = req_u64(mh, "keyEpoch", ctx)?;
        if version < 1 || key_epoch < 1 {
            return Err(SyncError::protocol(
                "leave request membersHead version and keyEpoch must be >= 1",
            ));
        }
        let mh_state_hash = req_non_empty_str(mh, "stateHash", ctx)?;
        let mh_key_fp = req_non_empty_str(mh, "keyFingerprint", ctx)?;
        if !is_sha256_hex(&mh_state_hash) || !is_sha256_hex(&mh_key_fp) {
            return Err(SyncError::protocol(
                "leave request membersHead stateHash and keyFingerprint must be 64-hex",
            ));
        }
        Ok(Self {
            organization_id: req_non_empty_str(obj, "organizationId", ctx)?,
            user_id: req_non_empty_str(obj, "userId", ctx)?,
            requested_at: req_non_empty_str(obj, "requestedAt", ctx)?,
            members_head: OrganizationLeaveMembersHead {
                principal_id: req_non_empty_str(mh, "principalId", ctx)?,
                version,
                key_epoch,
                state_hash: mh_state_hash,
                key_fingerprint: mh_key_fp,
            },
            signer_device_id: req_non_empty_str(obj, "signerDeviceId", ctx)?,
            signer_key_fingerprint: fp,
            signature: req_non_empty_str(obj, "signature", ctx)?,
        })
    }
}

/// Signs an [`OrganizationLeaveRequest`] using `organization_leave_request_frame`
/// and ML-DSA-87.
///
/// # Errors
/// Returns [`SyncError`] on RNG failure, canonical framing refusal, or signing failure.
pub fn sign_organization_leave_request<R: RngPort + ?Sized>(
    rng: &mut R,
    signer: &PrincipalSigner<'_>,
    organization_id: &str,
    requested_at: &str,
    members_head: &OrganizationLeaveMembersHead,
) -> Result<OrganizationLeaveRequest, SyncError> {
    let signer_fp = hex_lower(&sha256_bytes(signer.signing_public_key));
    let unsigned = crate::json_obj! {
            "organizationId": organization_id,
            "userId": signer.user_id,
            "requestedAt": requested_at,
            "membersHead": crate::json_obj! {
                "principalId": &members_head.principal_id,
                "version": members_head.version,
                "keyEpoch": members_head.key_epoch,
                "stateHash": &members_head.state_hash,
                "keyFingerprint": &members_head.key_fingerprint,
    },
            "signerDeviceId": signer.device_id,
            "signerKeyFingerprint": &signer_fp,
        };
    let art = artifact_from_json(&unsigned)?;
    let frame = read_artifact(
        Some(&art),
        "organizationLeaveRequest",
        organization_leave_request_frame,
    )??;
    let mut sig_rnd = Zeroizing::new([0_u8; 32]);
    rng.fill_bytes(&mut *sig_rnd)?;
    let sig = ml_dsa87_sign(&frame, signer.signing_secret_key, &*sig_rnd, &[], false)?;
    Ok(OrganizationLeaveRequest {
        organization_id: organization_id.to_owned(),
        user_id: signer.user_id.to_owned(),
        requested_at: requested_at.to_owned(),
        members_head: members_head.clone(),
        signer_device_id: signer.device_id.to_owned(),
        signer_key_fingerprint: signer_fp,
        signature: encode_canonical_base64(&sig),
    })
}

/// Verifies a member's signed [`OrganizationLeaveRequest`] against the expected
/// organization, member user ID, reserved Members group ID, and the member's
/// trusted ML-DSA-87 signing public key.
///
/// # Errors
/// Returns [`SyncError`] if organization/user/group binding, key fingerprint,
/// canonical base64 signature, or ML-DSA-87 verification fails.
pub fn verify_organization_leave_request(
    request: &OrganizationLeaveRequest,
    expected_organization_id: &str,
    expected_user_id: &str,
    expected_members_group_id: &str,
    trusted_signing_public_key: &[u8],
) -> Result<(), SyncError> {
    if request.organization_id != expected_organization_id {
        return Err(SyncError::protocol("leave request organizationId mismatch"));
    }
    if request.user_id != expected_user_id {
        return Err(SyncError::protocol("leave request userId mismatch"));
    }
    if request.members_head.principal_id != expected_members_group_id {
        return Err(SyncError::protocol(
            "leave request membersHead principalId mismatch",
        ));
    }
    let expected_fp = hex_lower(&sha256_bytes(trusted_signing_public_key));
    if request.signer_key_fingerprint != expected_fp {
        return Err(SyncError::protocol(
            "leave request signerKeyFingerprint mismatch",
        ));
    }
    let sig = decode_canonical_base64(&request.signature)
        .ok_or_else(|| SyncError::protocol("leave request signature is not canonical base64"))?;
    let art = artifact_from_json(&request.to_json())?;
    let frame = read_artifact(
        Some(&art),
        "organizationLeaveRequest",
        organization_leave_request_frame,
    )??;
    if !ml_dsa87_verify(&sig, &frame, trusted_signing_public_key, &[]) {
        return Err(SyncError::protocol(
            "organization leave request signature is invalid",
        ));
    }
    Ok(())
}

/// Files a signed leave request via `PUT /organization-memberships/{organization_id}/leave-request`.
///
/// # Errors
/// Returns [`SyncError`] on invalid org ID, HTTP error, or malformed response.
pub fn file_organization_leave_request<H: HttpPort + ?Sized, K: ClockPort + ?Sized>(
    client: &mut AdminHttpClient<'_, H, K>,
    request: &OrganizationLeaveRequest,
) -> Result<OrganizationMembership, SyncError> {
    validate_path_segment(&request.organization_id, "organizationId")?;
    let path = format!(
        "/organization-memberships/{}/leave-request",
        request.organization_id
    );
    let body = request.to_json();
    let resp = client.put_json(&path, Some(&body), true)?;
    parse_membership(&resp)
}

/// Withdraws a pending leave request via
/// `DELETE /organization-memberships/{organization_id}/leave-request`.
///
/// # Errors
/// Returns [`SyncError`] on invalid org ID, HTTP error, or malformed response.
pub fn withdraw_organization_leave_request<H: HttpPort + ?Sized, K: ClockPort + ?Sized>(
    client: &mut AdminHttpClient<'_, H, K>,
    organization_id: &str,
) -> Result<OrganizationMembership, SyncError> {
    validate_path_segment(organization_id, "organizationId")?;
    let path = format!("/organization-memberships/{organization_id}/leave-request");
    let resp = client.delete_json(&path, None, true)?;
    parse_membership(&resp)
}
