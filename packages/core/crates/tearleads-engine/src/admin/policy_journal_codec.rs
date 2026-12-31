//! ML-DSA-87 sealing, opening, scope/record IDs, shape validation, and commit
//! receipt verification for `principal_mutation_journal` entries.

use serde_json::Value;
use tearleads_client::ports::RngPort;
use tearleads_client::repos::principal_policy::PrincipalMutationJournalRow;
use tearleads_core::canonical::canonicalize_json;
use tearleads_core::hash::sha256_bytes;
use tearleads_core::keying::base64::{decode_canonical_base64, encode_canonical_base64};
use tearleads_core::keying::{KeyingRefusal, KeyingVerificationCode};
use tearleads_core::pqc::{ml_dsa87_sign, ml_dsa87_verify};
use zeroize::Zeroizing;

use super::policy_journal::{AuthoredPrincipalMutation, PrincipalMutationJournalScope};
pub use super::policy_mutations::parse::OperationReceiptResponseWire;
use super::policy_mutations::parse::{
    AuthoredPolicyRequestRef, PolicyMutationResponseWire, parse_authored_mutation,
};
use super::policy_mutations::{
    assert_principal_policy_mutation_receipt, compute_authored_policy_head,
};
use super::wire::{req_bool, req_non_empty_str, req_obj, req_str};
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
    let tuple = serde_json::to_string(&crate::json_arr![
        UNREADABLE_RECORD_DOMAIN,
        &row.scope_id,
        &row.organization_id,
        &row.serialized_request,
        &row.signature
    ])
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
        return Err(SyncError::crypto(
            "principal mutation journal signing key differs from scope",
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

fn assert_receipt_part(
    authored: AuthoredPolicyRequestRef<'_>,
    resp: &serde_json::Map<String, Value>,
    part: &str,
    label: &str,
) -> Result<(), SyncError> {
    let resp_part = resp
        .get(part)
        .ok_or_else(|| SyncError::Protocol(format!("{label} receipt missing {part}")))?;
    let _ = assert_principal_policy_mutation_receipt(
        authored,
        PolicyMutationResponseWire::from_wire(resp_part),
    )?;
    Ok(())
}

/// Verifies a server response against the exact authored principal operation.
///
/// # Errors
/// Returns [`SyncError::Protocol`] if the response shape or committed heads disagree.
pub fn assert_authored_principal_operation_receipt(
    mutation: &AuthoredPrincipalMutation,
    response: OperationReceiptResponseWire<'_>,
) -> Result<(), SyncError> {
    let resp = response.as_object("principal_mutation_receipt")?;
    match mutation {
        AuthoredPrincipalMutation::Compound { request, .. } => {
            let req = req_obj(request, "compound_request")?;
            for part in ["groupPolicy", "organizationPolicy"] {
                let req_part = req.get(part).ok_or_else(|| {
                    SyncError::Protocol(format!("compound request missing {part}"))
                })?;
                assert_receipt_part(
                    AuthoredPolicyRequestRef::from_authored(req_part),
                    resp,
                    part,
                    "compound",
                )?;
            }
            let req_member = req.get("memberPolicy").filter(|v| !v.is_null());
            let resp_member = resp.get("memberPolicy").filter(|v| !v.is_null());
            match (req_member, resp_member) {
                (Some(rm), Some(pm)) => {
                    let _ = assert_principal_policy_mutation_receipt(
                        AuthoredPolicyRequestRef::from_authored(rm),
                        PolicyMutationResponseWire::from_wire(pm),
                    )?;
                }
                (None, None) => {}
                _ => {
                    return Err(SyncError::protocol(
                        "principal mutation receipt memberPolicy presence differs",
                    ));
                }
            }
            Ok(())
        }
        AuthoredPrincipalMutation::GroupCreate { group_id, request } => {
            let req = req_obj(request, "group_create_request")?;
            let init_policy = req.get("initialGroupPolicy").ok_or_else(|| {
                SyncError::protocol("group-create request missing initialGroupPolicy")
            })?;
            let org_policy = req.get("organizationPolicy").ok_or_else(|| {
                SyncError::protocol("group-create request missing organizationPolicy")
            })?;
            let expected_group = compute_authored_policy_head(init_policy)?;
            let group_resp = req_obj(
                resp.get("group")
                    .ok_or_else(|| SyncError::protocol("group-create receipt missing group"))?,
                "group_create_receipt.group",
            )?;
            if req_non_empty_str(group_resp, "groupId", "group_create_receipt.group")? != *group_id
            {
                return Err(SyncError::protocol("group-create receipt groupId differs"));
            }
            let cur_state = req_obj(
                group_resp.get("currentState").ok_or_else(|| {
                    SyncError::protocol("group-create receipt missing currentState")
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
            assert_receipt_part(
                AuthoredPolicyRequestRef::from_authored(org_policy),
                resp,
                "organizationPolicy",
                "group-create",
            )
        }
        AuthoredPrincipalMutation::GroupDelete { group_id, request } => {
            let req = req_obj(request, "group_delete_request")?;
            let org_policy = req.get("organizationPolicy").ok_or_else(|| {
                SyncError::protocol("group-delete request missing organizationPolicy")
            })?;
            let expected_org = compute_authored_policy_head(org_policy)?;
            if !req_bool(resp, "deleted", "group_delete_receipt")?
                || req_non_empty_str(resp, "groupId", "group_delete_receipt")? != *group_id
                || req_non_empty_str(resp, "organizationId", "group_delete_receipt")?
                    != expected_org.principal_id
            {
                return Err(SyncError::protocol("group-delete receipt target differs"));
            }
            assert_receipt_part(
                AuthoredPolicyRequestRef::from_authored(org_policy),
                resp,
                "organizationPolicy",
                "group-delete",
            )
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
        return Err(SyncError::protocol(
            "principal mutation journal requires a complete scope",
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
    serde_json::to_string(&crate::json_arr![sj, serialized_request])
        .map(String::into_bytes)
        .map_err(|e| SyncError::Protocol(format!("failed to encode journal signing tuple: {e}")))
}
