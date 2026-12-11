//! ML-DSA-87 sealing, opening, scope/record IDs, shape validation, and commit
//! receipt verification for `principal_mutation_journal` entries.

use serde_json::{Value, json};
use tearleads_client::ports::RngPort;
use tearleads_client::repos::principal_policy::PrincipalMutationJournalRow;
use tearleads_core::canonical::{ArtifactSigner, canonicalize_json, parse_artifact_signer};
use tearleads_core::hash::sha256_bytes;
use tearleads_core::keying::base64::{decode_canonical_base64, encode_canonical_base64};
use tearleads_core::keying::{KeyingRefusal, KeyingVerificationCode};
use tearleads_core::pqc::{ml_dsa87_sign, ml_dsa87_verify};
use zeroize::Zeroizing;

use super::policy_journal::{AuthoredPrincipalMutation, PrincipalMutationJournalScope};
use super::policy_mutations::{
    assert_principal_policy_mutation_receipt, compute_authored_policy_head,
};
use super::wire::{is_uuid_v4, req_bool, req_non_empty_str, req_obj, req_str};
use crate::sync::{SyncError, hex_lower};

const JOURNAL_DOMAIN: &str = "tearleads.sdk.principal-mutation.v1";
const UNREADABLE_RECORD_DOMAIN: &str = "tearleads.sdk.unreadable-principal-mutation.v1";

/// Computes the deterministic base64 SHA-256 `scope_id` for `scope`.
///
/// # Errors
/// Returns [`SyncError::Protocol`] if any required scope field is empty.
pub fn principal_mutation_journal_scope_id(
    scope: &PrincipalMutationJournalScope,
) -> Result<String, SyncError> {
    let sj = scope_json(scope)?;
    Ok(encode_canonical_base64(&sha256_bytes(sj.as_bytes())))
}

/// Computes the deterministic base64 SHA-256 `record_id` identifying the exact
/// raw bytes of an unreadable `PrincipalMutationJournalRow` for acknowledged discard.
///
/// # Errors
/// Returns [`SyncError::Protocol`] if JSON encoding fails.
pub fn principal_mutation_journal_record_id(
    row: &PrincipalMutationJournalRow,
) -> Result<String, SyncError> {
    let tuple = serde_json::to_string(&json!([
        UNREADABLE_RECORD_DOMAIN,
        row.scope_id,
        row.organization_id,
        row.serialized_request,
        row.signature,
    ]))
    .map_err(|e| SyncError::Protocol(format!("failed to encode journal record id tuple: {e}")))?;
    Ok(encode_canonical_base64(&sha256_bytes(tuple.as_bytes())))
}

/// Validates, canonicalizes, and ML-DSA-87 signs `mutation` under `scope` for
/// durable write-ahead persistence in `principal_mutation_journal`.
///
/// # Errors
/// Returns [`SyncError`] on invalid mutation/scope binding, key mismatch, or signing error.
pub fn seal_principal_mutation<R: RngPort + ?Sized>(
    rng: &mut R,
    scope: &PrincipalMutationJournalScope,
    mutation: &AuthoredPrincipalMutation,
    signing_public_key: &[u8],
    signing_secret_key: &[u8],
) -> Result<PrincipalMutationJournalRow, SyncError> {
    let validated = parse_authored_mutation(&mutation.to_json(), scope)?;
    let raw = serde_json::to_string(&validated.to_json())
        .map_err(|e| SyncError::Protocol(format!("failed to serialize mutation: {e}")))?;
    let serialized_request = canonicalize_json(&raw)
        .map_err(|e| SyncError::Protocol(format!("failed to canonicalize mutation JSON: {e}")))?;
    if hex_lower(&sha256_bytes(signing_public_key)) != scope.signing_fingerprint {
        return Err(SyncError::Crypto(
            "principal mutation journal signing key differs from scope".to_owned(),
        ));
    }
    let bytes = signed_journal_bytes(scope, &serialized_request)?;
    let mut hedge = Zeroizing::new([0_u8; 32]);
    rng.fill_bytes(&mut *hedge)?;
    let sig = ml_dsa87_sign(&bytes, signing_secret_key, &*hedge, &[], false)?;
    if !ml_dsa87_verify(&sig, &bytes, signing_public_key, &[]) {
        return Err(SyncError::Keying(KeyingRefusal::verification(
            KeyingVerificationCode::SignerMismatch,
            "principal mutation journal signing key pair differs",
        )));
    }
    Ok(PrincipalMutationJournalRow {
        scope_id: principal_mutation_journal_scope_id(scope)?,
        organization_id: scope.organization_id.clone(),
        identity_bundle_format: 1,
        serialized_request,
        signature: encode_canonical_base64(&sig),
    })
}

/// Authenticates `row`'s scope, organization, key fingerprint, and ML-DSA-87
/// signature BEFORE parsing its JSON body.
///
/// # Errors
/// Returns [`SyncError::Keying`] (`SignatureMismatch` on auth failure, `InvalidShape` on format).
pub fn open_principal_mutation(
    scope: &PrincipalMutationJournalScope,
    row: &PrincipalMutationJournalRow,
    signing_public_key: &[u8],
) -> Result<AuthoredPrincipalMutation, SyncError> {
    let auth_fail = || {
        SyncError::Keying(KeyingRefusal::verification(
            KeyingVerificationCode::SignatureMismatch,
            "saved principal mutation could not be authenticated",
        ))
    };
    let expected_scope = principal_mutation_journal_scope_id(scope).map_err(|_| auth_fail())?;
    let bytes = signed_journal_bytes(scope, &row.serialized_request).map_err(|_| auth_fail())?;
    let sig = decode_canonical_base64(&row.signature).ok_or_else(auth_fail)?;
    if row.organization_id != scope.organization_id
        || row.scope_id != expected_scope
        || hex_lower(&sha256_bytes(signing_public_key)) != scope.signing_fingerprint
        || !ml_dsa87_verify(&sig, &bytes, signing_public_key, &[])
    {
        return Err(auth_fail());
    }
    let parsed: Value = serde_json::from_str(&row.serialized_request).map_err(|_| {
        SyncError::Keying(KeyingRefusal::verification(
            KeyingVerificationCode::InvalidShape,
            "authenticated principal mutation has invalid JSON",
        ))
    })?;
    parse_authored_mutation(&parsed, scope).map_err(|_| {
        SyncError::Keying(KeyingRefusal::verification(
            KeyingVerificationCode::InvalidShape,
            "authenticated principal mutation has an unsupported or invalid format",
        ))
    })
}

/// Verifies a server response against the exact authored principal operation.
///
/// # Errors
/// Returns [`SyncError::Protocol`] if the response shape or committed heads disagree.
pub fn assert_authored_principal_operation_receipt(
    mutation: &AuthoredPrincipalMutation,
    response: &Value,
) -> Result<(), SyncError> {
    let resp = req_obj(response, "principal_mutation_receipt")?;
    match mutation {
        AuthoredPrincipalMutation::Compound { request, .. } => {
            let req = req_obj(request, "compound_request")?;
            for part in ["groupPolicy", "organizationPolicy"] {
                let req_part = req.get(part).ok_or_else(|| {
                    SyncError::Protocol(format!("compound request missing {part}"))
                })?;
                let resp_part = resp.get(part).ok_or_else(|| {
                    SyncError::Protocol(format!("compound receipt missing {part}"))
                })?;
                let _ = assert_principal_policy_mutation_receipt(req_part, resp_part)?;
            }
            let req_member = req.get("memberPolicy").filter(|v| !v.is_null());
            let resp_member = resp.get("memberPolicy").filter(|v| !v.is_null());
            match (req_member, resp_member) {
                (Some(rm), Some(pm)) => {
                    let _ = assert_principal_policy_mutation_receipt(rm, pm)?;
                }
                (None, None) => {}
                _ => {
                    return Err(SyncError::Protocol(
                        "principal mutation receipt memberPolicy presence differs".to_owned(),
                    ));
                }
            }
            Ok(())
        }
        AuthoredPrincipalMutation::GroupCreate { group_id, request } => {
            let req = req_obj(request, "group_create_request")?;
            let init_policy = req.get("initialGroupPolicy").ok_or_else(|| {
                SyncError::Protocol("group-create request missing initialGroupPolicy".to_owned())
            })?;
            let org_policy = req.get("organizationPolicy").ok_or_else(|| {
                SyncError::Protocol("group-create request missing organizationPolicy".to_owned())
            })?;
            let expected_group = compute_authored_policy_head(init_policy)?;
            let group_resp = req_obj(
                resp.get("group").ok_or_else(|| {
                    SyncError::Protocol("group-create receipt missing group".to_owned())
                })?,
                "group_create_receipt.group",
            )?;
            if req_non_empty_str(group_resp, "groupId", "group_create_receipt.group")? != *group_id
            {
                return Err(SyncError::Protocol(
                    "group-create receipt groupId differs".to_owned(),
                ));
            }
            let cur_state = req_obj(
                group_resp.get("currentState").ok_or_else(|| {
                    SyncError::Protocol("group-create receipt missing currentState".to_owned())
                })?,
                "group_create_receipt.group.currentState",
            )?;
            if req_str(cur_state, "stateHash", "group_create_receipt")? != expected_group.state_hash
            {
                return Err(SyncError::Protocol(
                    "group-create receipt stateHash differs from authored initial policy"
                        .to_owned(),
                ));
            }
            let resp_org = resp.get("organizationPolicy").ok_or_else(|| {
                SyncError::Protocol("group-create receipt missing organizationPolicy".to_owned())
            })?;
            let _ = assert_principal_policy_mutation_receipt(org_policy, resp_org)?;
            Ok(())
        }
        AuthoredPrincipalMutation::GroupDelete { group_id, request } => {
            let req = req_obj(request, "group_delete_request")?;
            let org_policy = req.get("organizationPolicy").ok_or_else(|| {
                SyncError::Protocol("group-delete request missing organizationPolicy".to_owned())
            })?;
            let expected_org = compute_authored_policy_head(org_policy)?;
            if !req_bool(resp, "deleted", "group_delete_receipt")?
                || req_non_empty_str(resp, "groupId", "group_delete_receipt")? != *group_id
                || req_non_empty_str(resp, "organizationId", "group_delete_receipt")?
                    != expected_org.principal_id
            {
                return Err(SyncError::Protocol(
                    "group-delete receipt target differs".to_owned(),
                ));
            }
            let resp_org = resp.get("organizationPolicy").ok_or_else(|| {
                SyncError::Protocol("group-delete receipt missing organizationPolicy".to_owned())
            })?;
            let _ = assert_principal_policy_mutation_receipt(org_policy, resp_org)?;
            Ok(())
        }
    }
}

fn scope_json(scope: &PrincipalMutationJournalScope) -> Result<String, SyncError> {
    let mut parts = vec![
        JOURNAL_DOMAIN,
        scope.identity_trust_domain.as_str(),
        scope.organization_id.as_str(),
        scope.user_id.as_str(),
        scope.signing_fingerprint.as_str(),
    ];
    if let Some(ds) = &scope.device_signer {
        parts.push(ds.device_id.as_str());
        parts.push(ds.fingerprint.as_str());
    }
    if parts.iter().any(|s| s.is_empty()) {
        return Err(SyncError::Protocol(
            "principal mutation journal requires a complete scope".to_owned(),
        ));
    }
    serde_json::to_string(&parts)
        .map_err(|e| SyncError::Protocol(format!("failed to encode scope JSON: {e}")))
}

fn signed_journal_bytes(
    scope: &PrincipalMutationJournalScope,
    serialized_request: &str,
) -> Result<Vec<u8>, SyncError> {
    let sj = scope_json(scope)?;
    serde_json::to_string(&json!([sj, serialized_request]))
        .map(String::into_bytes)
        .map_err(|e| SyncError::Protocol(format!("failed to encode journal signing tuple: {e}")))
}

fn parse_authored_mutation(
    value: &Value,
    scope: &PrincipalMutationJournalScope,
) -> Result<AuthoredPrincipalMutation, SyncError> {
    let obj = req_obj(value, "journal_mutation")?;
    let kind = req_str(obj, "kind", "journal_mutation")?;
    let group_id = req_non_empty_str(obj, "groupId", "journal_mutation")?;
    if !is_uuid_v4(&group_id) {
        return Err(SyncError::Protocol(
            "principal mutation journal group target is not a valid UUID v4".to_owned(),
        ));
    }
    let body = obj
        .get("request")
        .ok_or_else(|| SyncError::Protocol("journal mutation missing request".to_owned()))?;
    let req_map = req_obj(body, "journal_mutation.request")?;
    match kind.as_str() {
        "group-create" => {
            if req_non_empty_str(req_map, "groupId", "group_create")? != group_id {
                return Err(SyncError::Protocol(
                    "group creation journal target differs".to_owned(),
                ));
            }
            assert_policy_state_scope(
                req_map.get("initialGroupPolicy"),
                "group",
                &group_id,
                scope,
            )?;
            assert_policy_state_scope(
                req_map.get("organizationPolicy"),
                "organization",
                &scope.organization_id,
                scope,
            )?;
            Ok(AuthoredPrincipalMutation::GroupCreate {
                group_id,
                request: body.clone(),
            })
        }
        "group-delete" => {
            assert_policy_state_scope(
                req_map.get("organizationPolicy"),
                "organization",
                &scope.organization_id,
                scope,
            )?;
            Ok(AuthoredPrincipalMutation::GroupDelete {
                group_id,
                request: body.clone(),
            })
        }
        "compound" => {
            assert_policy_state_scope(req_map.get("groupPolicy"), "group", &group_id, scope)?;
            if let Some(member_policy) = req_map.get("memberPolicy").filter(|v| !v.is_null()) {
                let m_state = member_policy
                    .get("state")
                    .and_then(Value::as_object)
                    .ok_or_else(|| {
                        SyncError::Protocol("memberPolicy missing state object".to_owned())
                    })?;
                let m_id = req_non_empty_str(m_state, "principalId", "memberPolicy.state")?;
                if m_id == group_id {
                    return Err(SyncError::Protocol(
                        "principal mutation journal Members target is duplicated".to_owned(),
                    ));
                }
                assert_policy_state_scope(Some(member_policy), "group", &m_id, scope)?;
            }
            assert_policy_state_scope(
                req_map.get("organizationPolicy"),
                "organization",
                &scope.organization_id,
                scope,
            )?;
            Ok(AuthoredPrincipalMutation::Compound {
                group_id,
                request: body.clone(),
            })
        }
        _ => Err(SyncError::Protocol(format!(
            "unsupported principal mutation journal kind '{kind}'"
        ))),
    }
}

fn assert_policy_state_scope(
    policy_val: Option<&Value>,
    expected_type: &str,
    expected_id: &str,
    scope: &PrincipalMutationJournalScope,
) -> Result<(), SyncError> {
    let policy = policy_val
        .and_then(Value::as_object)
        .ok_or_else(|| SyncError::Protocol("journal policy section missing".to_owned()))?;
    let state = policy
        .get("state")
        .and_then(Value::as_object)
        .ok_or_else(|| SyncError::Protocol("journal policy missing state".to_owned()))?;
    let p_type = req_str(state, "principalType", "policy.state")?;
    let p_id = req_non_empty_str(state, "principalId", "policy.state")?;
    let signer_uid = req_non_empty_str(state, "signerUserId", "policy.state")?;
    let signer_dev = req_non_empty_str(state, "signerDeviceId", "policy.state")?;
    let signer_fp = req_non_empty_str(state, "signerUserKeyFingerprint", "policy.state")?;
    let signer_matches = match parse_artifact_signer(&signer_dev) {
        ArtifactSigner::Root => signer_fp == scope.signing_fingerprint,
        ArtifactSigner::Device { device_id, .. } => scope
            .device_signer
            .as_ref()
            .is_some_and(|ds| ds.device_id == device_id && signer_fp == ds.fingerprint),
    };
    if p_type != expected_type
        || p_id != expected_id
        || signer_uid != scope.user_id
        || !signer_matches
    {
        return Err(SyncError::Protocol(
            "principal mutation journal target or signer differs".to_owned(),
        ));
    }
    Ok(())
}
