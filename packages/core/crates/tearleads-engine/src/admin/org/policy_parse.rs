//! Wire-JSON boundary types and parsers for authored principal policy heads,
//! mutation receipts, journaled operations, and unverified group-name projections.

use serde_json::{Map, Value};
use tearleads_core::canonical::{ArtifactSigner, parse_artifact_signer};
use tearleads_core::keying::principal::PrincipalState;
use tearleads_core::keying::read_artifact;

use crate::admin::policy_journal::{AuthoredPrincipalMutation, PrincipalMutationJournalScope};
use crate::admin::policy_mutations::PrincipalPolicyMutationAck;
use crate::admin::policy_types::PrincipalHeadRef;
use crate::admin::wire::{is_uuid_v4, req_array, req_non_empty_str, req_obj, req_str, req_u64};
use crate::sync::{SyncError, artifact_from_json, hex_lower};

/// Unverified container projection JSON handed to a container-key opener when
/// opening a group's signed name (`group_choice` checks the resulting key
/// against the signed policy, so the server projection itself is untrusted).
#[derive(Debug, Clone, Copy)]
#[repr(transparent)]
pub struct UnverifiedContainerProjectionWire<'a>(&'a Value);

impl<'a> UnverifiedContainerProjectionWire<'a> {
    /// Exposes the raw projection JSON for key-opening callers.
    #[must_use]
    pub const fn as_value(self) -> &'a Value {
        self.0
    }

    /// Wraps an unverified container projection JSON value.
    #[must_use]
    pub const fn from_wire(projection: &'a Value) -> Self {
        Self(projection)
    }
}

/// Locally authored `PutPrincipalPolicyRequest` JSON (trusted input authored
/// by this device) passed into [`crate::admin::policy_mutations::assert_principal_policy_mutation_receipt`].
#[derive(Debug, Clone, Copy)]
#[repr(transparent)]
pub struct AuthoredPolicyRequestRef<'a>(&'a Value);

impl<'a> AuthoredPolicyRequestRef<'a> {
    /// Computes the expected [`PrincipalHeadRef`] from this authored request.
    ///
    /// # Errors
    /// Returns [`SyncError`] if the authored request state is malformed.
    pub fn expected_head(self) -> Result<PrincipalHeadRef, SyncError> {
        compute_authored_policy_head(self.0)
    }

    /// Wraps a locally authored `PutPrincipalPolicyRequest` JSON value.
    #[must_use]
    pub const fn from_authored(request: &'a Value) -> Self {
        Self(request)
    }
}

/// Unverified server `PrincipalPolicyMutationResponse` JSON passed into
/// [`crate::admin::policy_mutations::assert_principal_policy_mutation_receipt`].
#[derive(Debug, Clone, Copy)]
#[repr(transparent)]
pub struct PolicyMutationResponseWire<'a>(&'a Value);

impl<'a> PolicyMutationResponseWire<'a> {
    /// Parses the server's acknowledged timestamp, head, and container mutations.
    ///
    /// # Errors
    /// Returns [`SyncError::Protocol`] if the wire response is malformed.
    pub fn parse_ack(self) -> Result<PrincipalPolicyMutationAck, SyncError> {
        let ctx = "principal_policy_mutation_response";
        let root = req_obj(self.0, ctx)?;
        let created_at = req_str(root, "createdAt", ctx)?;
        let head = PrincipalHeadRef::from_json(
            root.get("head")
                .ok_or_else(|| SyncError::protocol("policy mutation response missing head"))?,
        )?;
        let container_mutations = req_array(root, "containerMutations", ctx)?.to_vec();
        Ok(PrincipalPolicyMutationAck {
            created_at,
            head,
            container_mutations,
        })
    }

    /// Wraps an unverified server policy mutation response JSON value.
    #[must_use]
    pub const fn from_wire(response: &'a Value) -> Self {
        Self(response)
    }
}

/// Unverified server receipt JSON for a journaled principal operation
/// (compound update, group creation, or group deletion).
#[derive(Debug, Clone, Copy)]
#[repr(transparent)]
pub struct OperationReceiptResponseWire<'a>(&'a Value);

impl<'a> OperationReceiptResponseWire<'a> {
    /// Validates that the receipt body is a JSON object.
    ///
    /// # Errors
    /// Returns [`SyncError::Protocol`] if the receipt is not a JSON object.
    pub fn as_object(self, ctx: &str) -> Result<&'a Map<String, Value>, SyncError> {
        req_obj(self.0, ctx)
    }

    /// Wraps an unverified server operation receipt JSON value.
    #[must_use]
    pub const fn from_wire(response: &'a Value) -> Self {
        Self(response)
    }
}

impl PrincipalHeadRef {
    /// Parses wire JSON into [`PrincipalHeadRef`].
    ///
    /// # Errors
    /// Returns [`SyncError::Protocol`] if fields are missing or invalid.
    #[inline(never)]
    pub fn from_json(value: &Value) -> Result<Self, SyncError> {
        let ctx = "principal_head_ref";
        let obj = req_obj(value, ctx)?;
        Self::new_validated(
            req_str(obj, "principalType", ctx)?,
            req_non_empty_str(obj, "principalId", ctx)?,
            req_u64(obj, "version", ctx)?,
            req_u64(obj, "keyEpoch", ctx)?,
            req_non_empty_str(obj, "stateHash", ctx)?,
            req_non_empty_str(obj, "keyFingerprint", ctx)?,
        )
    }
}

/// Computes the expected [`PrincipalHeadRef`] directly from an authored
/// `PutPrincipalPolicyRequest` JSON object via `tearleads-core`.
///
/// # Errors
/// Returns [`SyncError`] if the request state is malformed.
#[inline(never)]
pub fn compute_authored_policy_head(policy_request: &Value) -> Result<PrincipalHeadRef, SyncError> {
    let obj = req_obj(policy_request, "authored_policy_request")?;
    let state = obj
        .get("state")
        .ok_or_else(|| SyncError::protocol("authored policy request missing state"))?;
    let st_obj = req_obj(state, "authored_policy_request.state")?;
    let st_art = artifact_from_json(state)?;
    let state_hash = read_artifact(Some(&st_art), "state", |val| {
        Ok(hex_lower(&PrincipalState::normalize(val)?.hash()))
    })??;
    Ok(PrincipalHeadRef {
        principal_type: req_str(st_obj, "principalType", "authored_policy.state")?,
        principal_id: req_non_empty_str(st_obj, "principalId", "authored_policy.state")?,
        version: req_u64(st_obj, "version", "authored_policy.state")?,
        key_epoch: req_u64(st_obj, "keyEpoch", "authored_policy.state")?,
        state_hash,
        key_fingerprint: req_non_empty_str(st_obj, "keyFingerprint", "authored_policy.state")?,
    })
}

/// Parses and validates a journaled principal mutation payload against `scope`.
pub(in crate::admin) fn parse_authored_mutation(
    value: &Value,
    scope: &PrincipalMutationJournalScope,
) -> Result<AuthoredPrincipalMutation, SyncError> {
    let obj = req_obj(value, "journal_mutation")?;
    let kind = req_str(obj, "kind", "journal_mutation")?;
    let group_id = req_non_empty_str(obj, "groupId", "journal_mutation")?;
    if !is_uuid_v4(&group_id) {
        return Err(SyncError::protocol(
            "principal mutation journal group target is not a valid UUID v4",
        ));
    }
    let body = obj
        .get("request")
        .ok_or_else(|| SyncError::protocol("journal mutation missing request"))?;
    let req_map = req_obj(body, "journal_mutation.request")?;
    match kind.as_str() {
        "group-create" => {
            if req_non_empty_str(req_map, "groupId", "group_create")? != group_id {
                return Err(SyncError::protocol("group creation journal target differs"));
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
                    .ok_or_else(|| SyncError::protocol("memberPolicy missing state object"))?;
                let m_id = req_non_empty_str(m_state, "principalId", "memberPolicy.state")?;
                if m_id == group_id {
                    return Err(SyncError::protocol(
                        "principal mutation journal Members target is duplicated",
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
        .ok_or_else(|| SyncError::protocol("journal policy section missing"))?;
    let state = policy
        .get("state")
        .and_then(Value::as_object)
        .ok_or_else(|| SyncError::protocol("journal policy missing state"))?;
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
        return Err(SyncError::protocol(
            "principal mutation journal target or signer differs",
        ));
    }
    Ok(())
}

#[cfg(test)]
#[path = "policy_parse_tests.rs"]
mod tests;
