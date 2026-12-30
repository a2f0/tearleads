//! Principal policy synchronization (`GET /principals/{type}/{id}/policy`,
//! `GET /principals/{type}/{id}/policy/member-envelopes`), full cryptographic
//! chain & ML-DSA-87 signature verification via
//! [`tearleads_core::keying::principal::policy::verify_principal_policy`],
//! and monotonic anti-rollback checkpointing in `principal_policy_checkpoints`.

use serde_json::Value;
use tearleads_client::ports::{ClockPort, HttpPort, StoragePort};
use tearleads_client::repos::checkpoints::{PrincipalPolicyCheckpoint, PrincipalPolicyPin};
use tearleads_core::hash::sha256_bytes;
use tearleads_core::keying::principal::policy::{
    PolicyChainEntryInput, PolicyChainInput, PolicyCurrentArtifacts, verify_principal_policy,
};
use tearleads_core::keying::principal::principal_member_envelopes_root;
use tearleads_core::keying::{Obligations, read_artifact, read_artifacts};

use crate::sync::transport::http::SyncHttpClient;
use crate::sync::trust::organization_admins::OrganizationAdmins;
pub use crate::sync::trust::principal_sync_fetch::{
    PrincipalPolicyResolveSyncRequest, sync_principal_policy_with_resolver,
};
use crate::sync::{
    SyncError, artifact_from_json, f64_to_u64, hex_lower, is_sha256_hex, validate_path_segment,
    verify_obligations,
};

/// Resolved signer key bound to one principal policy chain signer.
#[derive(Debug, Clone)]
pub struct PrincipalPolicySignerKey {
    /// Signer user ID.
    pub user_id: String,
    /// Lowercase SHA-256 hex fingerprint of `signing_public_key`.
    pub signing_key_fingerprint: String,
    /// Raw ML-DSA-87 public key bytes (`2,592` bytes).
    pub signing_public_key: Vec<u8>,
}

/// Optional expected head reference that the fetched policy chain must hold.
#[derive(Debug, Clone, PartialEq, Eq, PartialOrd, Ord)]
pub struct ExpectedPrincipalHead {
    /// Principal kind (`"organization"` or `"group"`).
    pub principal_type: String,
    /// Principal ID.
    pub principal_id: String,
    /// Expected version (`>= 1`).
    pub version: u64,
    /// Expected key epoch (`>= 1`).
    pub key_epoch: u64,
    /// Expected 64-hex `keyFingerprint`.
    pub key_fingerprint: String,
    /// Expected 64-hex `stateHash`.
    pub state_hash: String,
}

/// Verified principal policy head summary returned by [`sync_principal_policy`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct VerifiedPrincipalPolicyHead {
    /// `"organization"` or `"group"`.
    pub principal_type: String,
    /// Principal ID.
    pub principal_id: String,
    /// Verified current policy version (`>= 1`).
    pub version: u64,
    /// Verified current key epoch (`>= 1`).
    pub key_epoch: u64,
    /// Verified 64-hex `keyFingerprint`.
    pub key_fingerprint: String,
    /// Verified 64-hex `stateHash`.
    pub state_hash: String,
}

/// Outcome of [`sync_principal_policy`].
#[derive(Debug, Clone)]
pub enum PrincipalPolicySyncOutcome {
    /// Conditional fetch confirmed our pinned checkpoint is already current.
    Unchanged {
        /// Confirmed checkpoint pin.
        checkpoint: PrincipalPolicyCheckpoint,
    },
    /// Full bundle verified (including all ML-DSA-87 signatures) and pinned.
    Updated {
        /// Verified current head.
        head: VerifiedPrincipalPolicyHead,
        /// Updated monotonic `principal_policy_checkpoints` row.
        checkpoint: PrincipalPolicyCheckpoint,
        /// Raw verified bundle response JSON for downstream member-envelope / projection caching.
        bundle: Value,
    },
}

/// Parameters for [`sync_principal_policy`].
#[derive(Debug, Clone, Copy)]
pub struct PrincipalPolicySyncRequest<'a> {
    /// Owning organization ID pinned to `(principal_type, principal_id)`.
    pub organization_id: &'a str,
    /// `"organization"` or `"group"`.
    pub principal_type: &'a str,
    /// Principal identifier.
    pub principal_id: &'a str,
    /// Resolved trusted signer keys for ML-DSA-87 verification.
    pub signers: &'a [PrincipalPolicySignerKey],
    /// Optional expected head reference that the fetched policy chain must satisfy.
    /// Forces an unconditional fetch and refuses `{ unchanged: true }`.
    pub expected_reference: Option<&'a ExpectedPrincipalHead>,
    /// Current ISO-8601 timestamp for checkpoint persistence.
    pub now_iso: &'a str,
}

/// Synchronizes, verifies, and monotonically checkpoints a principal's policy
/// bundle via `GET /principals/{principalType}/{principalId}/policy`.
///
/// Enforces:
/// 1. Strict path-segment validation and immutable organization ownership
///    (`pin_principal_policy_owner`).
/// 2. Conditional `ifVersion` + `ifStateHash` fast path ONLY when pinned and
///    `expected_reference` is `None`; refuses `{ unchanged: true }` on any
///    unconditional fetch or whenever the returned head disagrees with the pin.
/// 3. Full `verify_principal_policy` verification + ML-DSA-87 signature checks
///    (`verify_obligations`) BEFORE trusting the bundle or advancing the pin.
/// 4. Monotonic anti-rollback + equivocation refusal via
///    `advance_principal_policy_checkpoint`.
///
/// # Errors
/// Returns [`SyncError`] on HTTP failure, invalid path ID, illegal `unchanged`
/// shortcut, keying/signature refusal, ownership conflict, rollback, or equivocation.
pub fn sync_principal_policy<S, H, K>(
    storage: &mut S,
    client: &mut SyncHttpClient<'_, H, K>,
    req: &PrincipalPolicySyncRequest<'_>,
) -> Result<PrincipalPolicySyncOutcome, SyncError>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
{
    let resolve_req = PrincipalPolicyResolveSyncRequest {
        organization_id: req.organization_id,
        principal_type: req.principal_type,
        principal_id: req.principal_id,
        expected_reference: req.expected_reference,
        force_unconditional: false,
        now_iso: req.now_iso,
    };
    sync_principal_policy_with_resolver(storage, client, &resolve_req, |_, _, _| {
        Ok(req.signers.to_vec())
    })
}

/// Fetches member envelopes for a verified policy head via
/// `GET /principals/{type}/{id}/policy/member-envelopes?stateHash=...` and
/// validates `principalType`, `principalId`, `epoch`, `stateHash`, and the
/// canonical `memberEnvelopesRoot` against the signed policy state before
/// returning them.
///
/// # Errors
/// Returns [`SyncError`] on invalid parameters, HTTP failure, header/identity
/// mismatch, malformed response, or `memberEnvelopesRoot` mismatch.
pub fn fetch_principal_member_envelopes<
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
>(
    storage: &mut S,
    client: &mut SyncHttpClient<'_, H, K>,
    principal_type: &str,
    principal_id: &str,
    expected_key_epoch: u64,
    state_hash: &str,
    expected_member_envelopes_root: &str,
) -> Result<Value, SyncError> {
    if principal_type != "organization" && principal_type != "group" {
        return Err(SyncError::Protocol(format!(
            "unsupported principal_type: {principal_type}"
        )));
    }
    validate_path_segment(principal_id, "principalId")?;
    if expected_key_epoch < 1
        || !is_sha256_hex(state_hash)
        || !is_sha256_hex(expected_member_envelopes_root)
    {
        return Err(SyncError::protocol(
            "member-envelopes requires epoch >= 1 and 64-char lowercase hex hashes",
        ));
    }
    let path = format!(
        "/principals/{principal_type}/{principal_id}/policy/member-envelopes?stateHash={state_hash}"
    );
    let resp = client.get_json_verified(storage, &path, true)?;
    verify_principal_member_envelopes_response(
        &resp,
        principal_type,
        principal_id,
        expected_key_epoch,
        state_hash,
        expected_member_envelopes_root,
    )?;
    Ok(resp)
}

pub(crate) fn verify_principal_member_envelopes_response(
    resp: &Value,
    principal_type: &str,
    principal_id: &str,
    expected_key_epoch: u64,
    state_hash: &str,
    expected_member_envelopes_root: &str,
) -> Result<(), SyncError> {
    if resp.get("principalType").and_then(Value::as_str) != Some(principal_type)
        || resp.get("principalId").and_then(Value::as_str) != Some(principal_id)
        || resp.get("epoch").and_then(Value::as_u64) != Some(expected_key_epoch)
        || resp.get("stateHash").and_then(Value::as_str) != Some(state_hash)
    {
        return Err(SyncError::protocol(
            "member-envelopes response metadata disagreed with verified policy head",
        ));
    }
    let envelopes = resp
        .get("envelopes")
        .filter(|v| v.is_array())
        .ok_or_else(|| SyncError::protocol("member-envelopes response missing envelopes array"))?;
    let envs_art = artifact_from_json(envelopes)?;
    let computed_root = read_artifact(Some(&envs_art), "envelopes", |val| {
        principal_member_envelopes_root(val).map(|digest| hex_lower(&digest))
    })??;
    if computed_root != expected_member_envelopes_root {
        return Err(SyncError::crypto(
            "member-envelopes response root disagreed with verified policy state",
        ));
    }
    Ok(())
}

struct PolicyBundleArtifacts {
    prev: tearleads_proto::v1::ArtifactJson,
    cur_state: tearleads_proto::v1::ArtifactJson,
    cur_proj: tearleads_proto::v1::ArtifactJson,
    cur_grants: tearleads_proto::v1::ArtifactJson,
    cur_envs: tearleads_proto::v1::ArtifactJson,
    signers: tearleads_proto::v1::ArtifactJson,
    ext_auth: tearleads_proto::v1::ArtifactJson,
    exp_ref: tearleads_proto::v1::ArtifactJson,
    local_cp: tearleads_proto::v1::ArtifactJson,
}

fn build_policy_bundle_artifacts(
    resp: &Value,
    signers: &[PrincipalPolicySignerKey],
    admins: Option<&OrganizationAdmins>,
    expected_reference: Option<&ExpectedPrincipalHead>,
    existing_cp: &PrincipalPolicyCheckpoint,
) -> Result<PolicyBundleArtifacts, SyncError> {
    for signer in signers {
        if hex_lower(&sha256_bytes(&signer.signing_public_key)) != signer.signing_key_fingerprint {
            return Err(SyncError::Crypto(format!(
                "principal policy signer {} fingerprint does not match signing_public_key",
                signer.user_id
            )));
        }
    }
    let signers_json = Value::Array(
        signers
            .iter()
            .map(|s| {
                crate::json_obj! {
                    "userId": &s.user_id,
                    "signingKeyFingerprint": &s.signing_key_fingerprint,
                }
            })
            .collect(),
    );
    let exp_ref_json = expected_reference.map_or(Value::Null, |r| {
        crate::json_obj! {
            "principalType": &r.principal_type,
            "principalId": &r.principal_id,
            "version": r.version,
            "keyEpoch": r.key_epoch,
            "keyFingerprint": &r.key_fingerprint,
            "stateHash": &r.state_hash,
        }
    });
    let cp_json = match &existing_cp.pin {
        PrincipalPolicyPin::OwnerOnly => Value::Null,
        PrincipalPolicyPin::Pinned {
            version,
            state_hash,
            ..
        } => crate::json_obj! {
                    "principalType": &existing_cp.principal_type,
                    "principalId": &existing_cp.principal_id,
                    "version": version,
                    "stateHash": state_hash,
        },
    };
    Ok(PolicyBundleArtifacts {
        prev: artifact_from_json(resp.get("previousStates").unwrap_or(&Value::Null))?,
        cur_state: artifact_from_json(resp.get("currentState").unwrap_or(&Value::Null))?,
        cur_proj: artifact_from_json(resp.get("currentProjection").unwrap_or(&Value::Null))?,
        cur_grants: artifact_from_json(resp.get("currentGrants").unwrap_or(&Value::Null))?,
        cur_envs: artifact_from_json(resp.get("currentMemberEnvelopes").unwrap_or(&Value::Null))?,
        signers: artifact_from_json(&signers_json)?,
        ext_auth: artifact_from_json(admins.map_or(&Value::Null, OrganizationAdmins::history))?,
        exp_ref: artifact_from_json(&exp_ref_json)?,
        local_cp: artifact_from_json(&cp_json)?,
    })
}

/// Verifies a policy whose signers are its own admins or, for a group, those of
/// the organization's Admins group `admins`.
pub(in crate::sync) fn verify_principal_policy_bundle_json(
    resp: &Value,
    signers: &[PrincipalPolicySignerKey],
    admins: Option<&OrganizationAdmins>,
    expected_reference: Option<&ExpectedPrincipalHead>,
    existing_cp: &PrincipalPolicyCheckpoint,
) -> Result<VerifiedPrincipalPolicyHead, SyncError> {
    let arts =
        build_policy_bundle_artifacts(resp, signers, admins, expected_reference, existing_cp)?;
    let payload_ciphertext = resp
        .get("currentPayload")
        .and_then(|p| p.get("ciphertext"))
        .and_then(Value::as_str)
        .map(str::as_bytes);
    let signer_pks: Vec<Vec<u8>> = signers
        .iter()
        .map(|s| s.signing_public_key.clone())
        .collect();

    let mut obligations = Obligations::new();
    let verify_result = read_artifacts(
        [
            (Some(&arts.prev), "previousStates"),
            (Some(&arts.cur_state), "currentState"),
            (Some(&arts.cur_proj), "currentProjection"),
            (Some(&arts.cur_grants), "currentGrants"),
            (Some(&arts.cur_envs), "currentMemberEnvelopes"),
            (Some(&arts.signers), "signers"),
            (Some(&arts.ext_auth), "externalAuthority"),
            (Some(&arts.exp_ref), "expectedReference"),
            (Some(&arts.local_cp), "localCheckpoint"),
        ],
        |[
            prev,
            cur_state,
            cur_proj,
            cur_grants,
            cur_envs,
            signers_val,
            ext_auth,
            exp_ref,
            local_cp,
        ]| {
            let verified = verify_principal_policy(
                &PolicyChainInput {
                    previous_states: prev,
                    current: PolicyChainEntryInput::inline(cur_state, cur_proj, cur_grants),
                    signers: signers_val,
                    signer_public_keys: &signer_pks,
                    detached_signer_keys: None,
                    external_authority: ext_auth,
                    expected_reference: exp_ref,
                    local_checkpoint: local_cp,
                    current_artifacts: Some(PolicyCurrentArtifacts {
                        payload_ciphertext,
                        detached_payload_hash: None,
                        member_envelopes: cur_envs,
                    }),
                },
                &mut obligations,
            )?;
            let last = verified.entries.last().ok_or_else(|| {
                tearleads_core::keying::KeyingRefusal::verification(
                    tearleads_core::keying::KeyingVerificationCode::MissingDependency,
                    "principal policy chain is empty",
                )
            })?;
            Ok((
                last.state.principal_type.to_owned(),
                last.state.principal_id.to_owned(),
                last.state.version,
                last.state.key_epoch,
                last.state.key_fingerprint.to_owned(),
                last.state_hash.to_owned(),
            ))
        },
    )?;
    // Always check ML-DSA-87 signature obligations FIRST (matching `settleKeyingOutcome`),
    // because refusals recorded after signatures travel behind those obligations.
    verify_obligations(&obligations)?;
    let (principal_type, principal_id, version_f64, key_epoch_f64, key_fingerprint, state_hash) =
        verify_result?;
    Ok(VerifiedPrincipalPolicyHead {
        principal_type,
        principal_id,
        version: f64_to_u64(version_f64)?,
        key_epoch: f64_to_u64(key_epoch_f64)?,
        key_fingerprint,
        state_hash,
    })
}
