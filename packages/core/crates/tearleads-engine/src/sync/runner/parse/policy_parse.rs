//! Principal policy-bundle and member-envelope JSON boundary parsers for
//! [`super::super::executor_caches`],
//! [`super::super::executor_principal_signers`], and
//! [`super::super::executor_principals`].

use serde_json::Value;

use super::trust_parse::{SignerTripletRef, non_empty_str};
use crate::sync::SyncError;
use crate::sync::mutations::author::{GroupPrincipalPolicyRef, HistoricalGroupPrincipalHead};
use crate::sync::steps::policy::step_policy_warmup::parse::MemberEnvelopesWire;
use crate::sync::trust::parse::principal_policy_parse::{
    PolicyBundleWire, VerifiedPolicyBundleRef,
};
use crate::sync::trust::recipient_checkpoints::extract_member_identities;

/// Public borrowed wire-JSON view over an unverified principal policy bundle
/// for cross-crate callers of [`crate::sync::executor::DefaultSyncLaneExecutor`].
#[derive(Debug, Clone, Copy)]
#[repr(transparent)]
pub struct PolicyBundleWireRef<'a>(&'a Value);

impl<'a> PolicyBundleWireRef<'a> {
    /// Wraps an unverified principal policy bundle JSON value.
    #[must_use]
    pub const fn from_wire(bundle: &'a Value) -> Self {
        Self(bundle)
    }

    #[must_use]
    pub(in crate::sync) const fn as_policy_wire(self) -> PolicyBundleWire<'a> {
        PolicyBundleWire::from_wire(self.0)
    }
}

/// Parsed member KEM envelope fields extracted from a verified group policy or
/// historical member-envelope response.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(in crate::sync) struct MemberEnvelopeEntry<'a> {
    pub(in crate::sync) user_id: &'a str,
    pub(in crate::sync) member_key_fingerprint: &'a str,
    pub(in crate::sync) kem_ciphertext_b64: &'a str,
    pub(in crate::sync) wrapped_key_b64: &'a str,
}

/// Zero-allocation iterator over parsed [`MemberEnvelopeEntry`] items from a slice.
pub(in crate::sync) struct MemberEnvelopeIter<'a>(std::slice::Iter<'a, Value>);

impl<'a> Iterator for MemberEnvelopeIter<'a> {
    type Item = MemberEnvelopeEntry<'a>;

    fn next(&mut self) -> Option<Self::Item> {
        for env in self.0.by_ref() {
            if let (
                Some(user_id),
                Some(member_key_fingerprint),
                Some(kem_ciphertext_b64),
                Some(wrapped_key_b64),
            ) = (
                env.get("userId").and_then(Value::as_str),
                env.get("memberKeyFingerprint").and_then(Value::as_str),
                env.get("kemCipherText").and_then(Value::as_str),
                env.get("wrappedKey").and_then(Value::as_str),
            ) {
                return Some(MemberEnvelopeEntry {
                    user_id,
                    member_key_fingerprint,
                    kem_ciphertext_b64,
                    wrapped_key_b64,
                });
            }
        }
        None
    }
}

fn req_state_version(state: &Value) -> Result<u64, SyncError> {
    state
        .get("version")
        .and_then(Value::as_u64)
        .filter(|&v| v >= 1)
        .ok_or_else(|| SyncError::protocol("policy state missing positive version"))
}

fn req_state_str<'a>(state: &'a Value, field: &str) -> Result<&'a str, SyncError> {
    state
        .get(field)
        .and_then(non_empty_str)
        .ok_or_else(|| SyncError::Protocol(format!("policy state missing {field}")))
}

fn parse_policy_state_entry(state: &Value) -> Result<(u64, SignerTripletRef<'_>), SyncError> {
    Ok((
        req_state_version(state)?,
        SignerTripletRef {
            user_id: req_state_str(state, "signerUserId")?,
            device_id: req_state_str(state, "signerDeviceId")?,
            key_fingerprint: req_state_str(state, "signerUserKeyFingerprint")?,
        },
    ))
}

/// Parses and orders (`version` ascending) every state's signer triplet from a
/// wire principal policy bundle (`previousStates` + `currentState`).
pub(in crate::sync) fn parse_ordered_policy_signers(
    bundle: PolicyBundleWire<'_>,
) -> Result<Vec<(u64, SignerTripletRef<'_>)>, SyncError> {
    let raw = bundle.as_value();
    let mut ordered_states: Vec<(u64, SignerTripletRef<'_>)> = Vec::new();
    if let Some(prev_arr) = raw.get("previousStates").and_then(Value::as_array) {
        for entry in prev_arr {
            let state = entry
                .get("state")
                .ok_or_else(|| SyncError::protocol("policy previousStates entry missing state"))?;
            ordered_states.push(parse_policy_state_entry(state)?);
        }
    }
    let cur_state = raw
        .get("currentState")
        .ok_or_else(|| SyncError::protocol("policy bundle missing currentState"))?;
    ordered_states.push(parse_policy_state_entry(cur_state)?);
    tearleads_core::canonical::sort_stable_by_key(&mut ordered_states, |(ver, _)| *ver);
    Ok(ordered_states)
}

/// Extracts `userId` strings from a policy state's projection array.
#[must_use]
pub(in crate::sync) fn extract_projection_user_ids(projection: Option<&Value>) -> Vec<String> {
    projection
        .and_then(Value::as_array)
        .map(|arr| {
            arr.iter()
                .filter_map(|m| m.get("userId").and_then(Value::as_str).map(str::to_owned))
                .collect()
        })
        .unwrap_or_default()
}

/// Parses a verified `group` policy bundle into a typed [`GroupPrincipalPolicyRef`].
pub(in crate::sync) fn parse_verified_group_policy_ref(
    bundle: VerifiedPolicyBundleRef<'_>,
    expected_principal_id: &str,
) -> Result<GroupPrincipalPolicyRef, SyncError> {
    let raw = bundle.as_value();
    let cur = raw
        .get("currentState")
        .ok_or_else(|| SyncError::protocol("policy bundle missing currentState"))?;
    let req_u64 = |k: &str| {
        cur.get(k)
            .and_then(Value::as_u64)
            .ok_or_else(|| SyncError::Protocol(format!("currentState missing {k}")))
    };
    let req_str = |k: &str| {
        cur.get(k)
            .and_then(Value::as_str)
            .map(str::to_owned)
            .ok_or_else(|| SyncError::Protocol(format!("currentState missing {k}")))
    };
    let mut historical_heads = Vec::new();
    if let Some(prev) = raw.get("previousStates").and_then(Value::as_array) {
        for entry in prev {
            if let Some(st) = entry.get("state")
                && let (Some(ver), Some(ep), Some(sh), Some(fp)) = (
                    st.get("version").and_then(Value::as_u64),
                    st.get("keyEpoch").and_then(Value::as_u64),
                    st.get("stateHash").and_then(Value::as_str),
                    st.get("keyFingerprint").and_then(Value::as_str),
                )
            {
                historical_heads.push(HistoricalGroupPrincipalHead {
                    version: ver,
                    key_epoch: ep,
                    state_hash: sh.to_owned(),
                    key_fingerprint: fp.to_owned(),
                    member_user_ids: extract_projection_user_ids(entry.get("projection")),
                    member_identities: extract_member_identities(entry.get("projection")),
                });
            }
        }
    }
    Ok(GroupPrincipalPolicyRef {
        principal_id: expected_principal_id.to_owned(),
        version: req_u64("version")?,
        key_epoch: req_u64("keyEpoch")?,
        state_hash: req_str("stateHash")?,
        key_fingerprint: req_str("keyFingerprint")?,
        encapsulation_public_key_b64: req_str("encapsulationPublicKey")?,
        member_user_ids: extract_projection_user_ids(raw.get("currentProjection")),
        member_identities: extract_member_identities(raw.get("currentProjection")),
        historical_heads,
    })
}

/// Iterates `currentMemberEnvelopes` entries from a verified group policy bundle.
#[must_use]
pub(in crate::sync) fn parse_current_member_envelopes(
    bundle: VerifiedPolicyBundleRef<'_>,
) -> Option<MemberEnvelopeIter<'_>> {
    let envs = bundle
        .as_value()
        .get("currentMemberEnvelopes")
        .and_then(|v| {
            v.get("envelopes")
                .and_then(Value::as_array)
                .or_else(|| v.as_array())
        })?;
    Some(MemberEnvelopeIter(envs.iter()))
}

/// Iterates typed member envelope entries from a wire [`MemberEnvelopesWire`] slice.
#[must_use]
pub(in crate::sync) fn parse_member_envelope_entries(
    envelopes: MemberEnvelopesWire<'_>,
) -> MemberEnvelopeIter<'_> {
    MemberEnvelopeIter(envelopes.0.iter())
}
