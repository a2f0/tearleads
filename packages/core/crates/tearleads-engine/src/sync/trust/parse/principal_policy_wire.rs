//! Wire artifact encoding, member-envelopes parsing, external authority JSON
//! assembly, and incremental resume helpers for [`super::principal_policy_parse::PolicyBundleWire`].

use serde_json::Value;
use tearleads_client::repos::checkpoints::{PrincipalPolicyCheckpoint, PrincipalPolicyPin};
use tearleads_core::canonical::StringSet;
use tearleads_core::hash::sha256_bytes;
use tearleads_proto::v1::ArtifactJson;

use super::principal_policy_parse::PolicyBundleWire;
use crate::admin::policy_types::PrincipalHeadRef;
use crate::sync::trust::organization_admins::OrganizationAdmins;
use crate::sync::trust::principal_sync::{ExpectedPrincipalHead, PrincipalPolicySignerKey};
use crate::sync::{SyncError, artifact_from_json, artifact_undefined, hex_lower};

/// Extracted parts of a policy bundle for incremental prefix-resume verification.
pub(in crate::sync) struct IncrementalBundleParts<'a> {
    pub(in crate::sync) cur_state: &'a Value,
    pub(in crate::sync) cur_proj: &'a Value,
    pub(in crate::sync) cur_grants: &'a Value,
    pub(in crate::sync) cur_payload: &'a Value,
    pub(in crate::sync) normalized_envs: Value,
    pub(in crate::sync) entries: Vec<Value>,
    pub(in crate::sync) head: PrincipalHeadRef,
}

/// Encoded Protobuf JSON artifacts for full policy-chain verification.
pub(in crate::sync) struct PolicyBundleArtifacts {
    pub(in crate::sync) prev: ArtifactJson,
    pub(in crate::sync) cur_state: ArtifactJson,
    pub(in crate::sync) cur_proj: ArtifactJson,
    pub(in crate::sync) cur_grants: ArtifactJson,
    pub(in crate::sync) cur_envs: ArtifactJson,
    pub(in crate::sync) signers: ArtifactJson,
    pub(in crate::sync) ext_auth: ArtifactJson,
    pub(in crate::sync) exp_ref: ArtifactJson,
    pub(in crate::sync) local_cp: ArtifactJson,
}

impl<'a> PolicyBundleWire<'a> {
    /// Extracts parts needed for incremental Merkle-prefix resume verification.
    #[must_use]
    pub(in crate::sync) fn extract_incremental_parts(self) -> Option<IncrementalBundleParts<'a>> {
        let raw = self.as_value();
        let cur_state = raw.get("currentState")?;
        let cur_proj = raw.get("currentProjection")?;
        let cur_grants = raw.get("currentGrants")?;
        let cur_payload = raw.get("currentPayload")?;
        let cur_envs_raw = raw.get("currentMemberEnvelopes")?;
        let prev_arr = raw.get("previousStates").and_then(Value::as_array)?;
        let mut entries = Vec::with_capacity(prev_arr.len() + 1);
        entries.extend(prev_arr.iter().cloned());
        entries.push(crate::json_obj! {
            "state": cur_state,
            "projection": cur_proj,
            "grants": cur_grants,
        });
        let head = PrincipalHeadRef {
            principal_type: cur_state.get("principalType")?.as_str()?.to_owned(),
            principal_id: cur_state.get("principalId")?.as_str()?.to_owned(),
            version: cur_state.get("version")?.as_u64()?,
            key_epoch: cur_state.get("keyEpoch")?.as_u64()?,
            state_hash: cur_state.get("stateHash")?.as_str()?.to_owned(),
            key_fingerprint: cur_state.get("keyFingerprint")?.as_str()?.to_owned(),
        };
        let normalized_envs = if cur_envs_raw.is_array() {
            crate::json_obj! {
                "principalType": &head.principal_type,
                "principalId": &head.principal_id,
                "epoch": head.key_epoch,
                "stateHash": &head.state_hash,
                "envelopes": cur_envs_raw,
            }
        } else {
            cur_envs_raw.clone()
        };
        Some(IncrementalBundleParts {
            cur_state,
            cur_proj,
            cur_grants,
            cur_payload,
            normalized_envs,
            entries,
            head,
        })
    }

    /// Encodes this wire policy bundle and verification inputs into [`PolicyBundleArtifacts`].
    ///
    /// # Errors
    /// Returns [`SyncError::Crypto`] on signer fingerprint mismatch or [`SyncError`] on
    /// artifact encoding failure.
    pub(in crate::sync) fn build_artifacts(
        self,
        signers: &[PrincipalPolicySignerKey],
        admins: Option<&OrganizationAdmins>,
        expected_reference: Option<&ExpectedPrincipalHead>,
        existing_cp: &PrincipalPolicyCheckpoint,
    ) -> Result<PolicyBundleArtifacts, SyncError> {
        for signer in signers {
            if hex_lower(&sha256_bytes(&signer.signing_public_key))
                != signer.signing_key_fingerprint
            {
                return Err(SyncError::Crypto(format!(
                    "principal policy signer {} fingerprint does not match signing_public_key",
                    signer.user_id
                )));
            }
        }
        let signers_json = signers_to_json(signers);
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
        let raw = self.as_value();
        Ok(PolicyBundleArtifacts {
            prev: artifact_from_json(raw.get("previousStates").unwrap_or(&Value::Null))?,
            cur_state: artifact_from_json(raw.get("currentState").unwrap_or(&Value::Null))?,
            cur_proj: artifact_from_json(raw.get("currentProjection").unwrap_or(&Value::Null))?,
            cur_grants: artifact_from_json(raw.get("currentGrants").unwrap_or(&Value::Null))?,
            cur_envs: artifact_from_json(
                raw.get("currentMemberEnvelopes").unwrap_or(&Value::Null),
            )?,
            signers: artifact_from_json(&signers_json)?,
            ext_auth: artifact_from_json(admins.map_or(&Value::Null, |a| a.history().as_value()))?,
            exp_ref: artifact_from_json(&exp_ref_json)?,
            local_cp: artifact_from_json(&cp_json)?,
        })
    }

    /// Builds a `PrincipalPolicyExternalAuthority` JSON object from a verified group
    /// policy bundle (`currentState`/`currentProjection` + `previousStates`).
    ///
    /// # Errors
    /// Returns [`SyncError::Protocol`] if required state or projection fields are missing.
    pub(in crate::sync) fn build_external_authority_json(
        self,
        expected_principal_id: &str,
    ) -> Result<Value, SyncError> {
        let raw = self.as_value();
        let cur_state = raw
            .get("currentState")
            .ok_or_else(|| SyncError::protocol("authority bundle missing currentState"))?;
        let cur_proj = raw
            .get("currentProjection")
            .ok_or_else(|| SyncError::protocol("authority bundle missing currentProjection"))?;
        let mut seen = StringSet::new();
        let mut states = Vec::new();
        if let Some(prev) = raw.get("previousStates").and_then(Value::as_array) {
            for entry in prev {
                if let (Some(st), Some(proj)) = (entry.get("state"), entry.get("projection")) {
                    let (head, key) = head_json_from_policy_state(st, expected_principal_id)?;
                    if seen.insert(key) {
                        states.push(crate::json_obj! { "head": head, "projection": proj });
                    }
                }
            }
        }
        let (current_head, cur_key) =
            head_json_from_policy_state(cur_state, expected_principal_id)?;
        if seen.insert(cur_key) {
            states.push(crate::json_obj! { "head": current_head.clone(), "projection": cur_proj });
        }
        Ok(crate::json_obj! {
            "currentHead": current_head,
            "states": states,
        })
    }
}

/// Borrowed wire-JSON view over a `GET /principals/.../policy/member-envelopes` response.
#[derive(Debug, Clone, Copy)]
#[repr(transparent)]
pub(crate) struct MemberEnvelopesResponseWire<'a>(&'a Value);

impl<'a> MemberEnvelopesResponseWire<'a> {
    /// Wraps an unverified member-envelopes HTTP response JSON object.
    #[must_use]
    pub(crate) const fn from_wire(resp: &'a Value) -> Self {
        Self(resp)
    }

    /// Validates header metadata (`principalType`, `principalId`, `epoch`, `stateHash`)
    /// and returns the encoded `envelopes` array artifact for canonical root verification.
    ///
    /// # Errors
    /// Returns [`SyncError::Protocol`] if metadata disagrees or `envelopes` is not an array.
    pub(in crate::sync) fn parse_and_encode_envelopes(
        self,
        principal_type: &str,
        principal_id: &str,
        expected_key_epoch: u64,
        state_hash: &str,
    ) -> Result<ArtifactJson, SyncError> {
        if self.0.get("principalType").and_then(Value::as_str) != Some(principal_type)
            || self.0.get("principalId").and_then(Value::as_str) != Some(principal_id)
            || self.0.get("epoch").and_then(Value::as_u64) != Some(expected_key_epoch)
            || self.0.get("stateHash").and_then(Value::as_str) != Some(state_hash)
        {
            return Err(SyncError::protocol(
                "member-envelopes response metadata disagreed with verified policy head",
            ));
        }
        let envelopes = self
            .0
            .get("envelopes")
            .filter(|v| v.is_array())
            .ok_or_else(|| {
                SyncError::protocol("member-envelopes response missing envelopes array")
            })?;
        artifact_from_json(envelopes)
    }
}

/// Borrowed slice of delta history entries for incremental policy bundle verification.
#[derive(Debug, Clone, Copy)]
#[repr(transparent)]
pub(in crate::sync) struct PolicyDeltaEntriesWire<'a>(&'a [Value]);

impl<'a> PolicyDeltaEntriesWire<'a> {
    /// Wraps a slice of delta history entry JSON objects.
    #[must_use]
    pub(in crate::sync) const fn from_wire(entries: &'a [Value]) -> Self {
        Self(entries)
    }

    /// Encodes the delta entries as a JSON array artifact.
    ///
    /// # Errors
    /// Returns [`SyncError`] if artifact serialization fails.
    pub(in crate::sync) fn to_artifact(self) -> Result<ArtifactJson, SyncError> {
        artifact_from_json(&Value::Array(self.0.to_vec()))
    }
}

/// Returns `true` when `entry`'s `state` matches `exp`'s `stateHash`, `keyEpoch`, and `keyFingerprint`.
#[must_use]
pub(in crate::sync) fn resumed_entry_matches_expected_head(
    entry: &Value,
    exp: &ExpectedPrincipalHead,
) -> bool {
    let Some(entry_state) = entry.get("state") else {
        return false;
    };
    entry_state.get("stateHash").and_then(Value::as_str) == Some(exp.state_hash.as_str())
        && entry_state.get("keyEpoch").and_then(Value::as_u64) == Some(exp.key_epoch)
        && entry_state.get("keyFingerprint").and_then(Value::as_str)
            == Some(exp.key_fingerprint.as_str())
}

pub(in crate::sync) fn opt_artifact_json(value: Option<&Value>) -> Result<ArtifactJson, SyncError> {
    match value {
        Some(v) => artifact_from_json(v),
        None => Ok(artifact_undefined()),
    }
}

pub(in crate::sync) fn signers_to_json(signers: &[PrincipalPolicySignerKey]) -> Value {
    Value::Array(
        signers
            .iter()
            .map(|s| {
                crate::json_obj! {
                    "userId": &s.user_id,
                    "signingKeyFingerprint": &s.signing_key_fingerprint,
                }
            })
            .collect(),
    )
}

pub(in crate::sync) fn expected_reference_to_json(r: &ExpectedPrincipalHead) -> Value {
    Value::Array(vec![crate::json_obj! {
        "principalType": &r.principal_type,
        "principalId": &r.principal_id,
        "version": r.version,
        "keyEpoch": r.key_epoch,
        "stateHash": &r.state_hash,
        "keyFingerprint": &r.key_fingerprint,
    }])
}

pub(in crate::sync) fn checkpoint_pin_to_json(pin: &PrincipalPolicyPin) -> Option<Value> {
    match pin {
        PrincipalPolicyPin::Pinned {
            version,
            state_hash,
            ..
        } => Some(crate::json_obj! { "version": version, "stateHash": state_hash }),
        PrincipalPolicyPin::OwnerOnly => None,
    }
}

fn head_json_from_policy_state(
    state: &Value,
    expected_principal_id: &str,
) -> Result<(Value, String), SyncError> {
    let version = state
        .get("version")
        .and_then(Value::as_u64)
        .ok_or_else(|| SyncError::protocol("authority state missing version"))?;
    let key_epoch = state
        .get("keyEpoch")
        .and_then(Value::as_u64)
        .ok_or_else(|| SyncError::protocol("authority state missing keyEpoch"))?;
    let state_hash = state
        .get("stateHash")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| SyncError::protocol("authority state missing stateHash"))?;
    let key_fp = state
        .get("keyFingerprint")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| SyncError::protocol("authority state missing keyFingerprint"))?;
    let head = crate::json_obj! {
        "principalType": "group",
        "principalId": expected_principal_id,
        "version": version,
        "keyEpoch": key_epoch,
        "stateHash": state_hash,
        "keyFingerprint": key_fp,
    };
    let key = format!(
        "{version}:{key_epoch}:{}:{state_hash}{key_fp}",
        state_hash.len()
    );
    Ok((head, key))
}
