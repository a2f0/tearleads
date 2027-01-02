//! Explicit wire-JSON parsing boundary for principal policy bundles,
//! external authority citations, and signer identities in
//! `sync/trust/{organization_admins,principal_sync*}`.

use serde_json::Value;
use tearleads_core::canonical::{ArtifactSigner, parse_artifact_signer};

use crate::admin::policy_types::PrincipalHeadRef;
use crate::sync::SyncError;
use crate::sync::trust::organization_admins::{OrganizationAdmins, unauthorized};
use crate::sync::trust::principal_sync::VerifiedPrincipalPolicyHead;

/// Borrowed wire-JSON view over an unverified principal policy bundle or policy
/// history page decoded from HTTP or local SQLite storage.
#[repr(transparent)]
#[derive(Debug, Clone, Copy)]
pub(in crate::sync) struct PolicyBundleWire<'a>(&'a Value);

/// Parsed `externalAuthority` group citation from one policy state.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(in crate::sync) struct ExternalAuthorityCitation<'a> {
    pub(in crate::sync) group_id: &'a str,
    pub(in crate::sync) version: u64,
}

impl<'a> PolicyBundleWire<'a> {
    /// Wraps an unverified policy bundle or policy history page JSON object.
    #[must_use]
    pub(in crate::sync) const fn from_wire(bundle: &'a Value) -> Self {
        Self(bundle)
    }

    /// Returns `true` when the wire response carries `unchanged: true`.
    #[must_use]
    pub(in crate::sync) fn is_unchanged(self) -> bool {
        self.0.get("unchanged").and_then(Value::as_bool) == Some(true)
    }

    /// Returns the underlying JSON object for downstream verification or storage.
    #[must_use]
    pub(in crate::sync) const fn as_value(self) -> &'a Value {
        self.0
    }

    /// Extracts `(version, stateHash)` from an `{ unchanged: true, head: ... }` response.
    ///
    /// # Errors
    /// Returns [`SyncError::Protocol`] if `head` is missing or not an object.
    pub(in crate::sync) fn parse_unchanged_head(
        self,
    ) -> Result<(Option<u64>, Option<&'a str>), SyncError> {
        let head = self
            .0
            .get("head")
            .and_then(Value::as_object)
            .ok_or_else(|| SyncError::protocol("unchanged policy response missing head"))?;
        Ok((
            head.get("version").and_then(Value::as_u64),
            head.get("stateHash").and_then(Value::as_str),
        ))
    }

    /// Iterates policy states oldest-first (`previousStates[*].state` then `currentState`).
    fn states(self) -> impl Iterator<Item = &'a Value> {
        let previous = self.0.get("previousStates").and_then(Value::as_array);
        previous
            .into_iter()
            .flatten()
            .filter_map(|entry| entry.get("state"))
            .chain(self.0.get("currentState"))
    }

    /// Parses all non-null `externalAuthority` group citations across the bundle's states.
    ///
    /// # Errors
    /// Returns `Unauthorized` if any `externalAuthority` entry does not name a group with
    /// non-empty `principalId` and integer `version`.
    pub(in crate::sync) fn parse_state_citations(
        self,
        group_id: &str,
    ) -> Result<Vec<ExternalAuthorityCitation<'a>>, SyncError> {
        let mut out = Vec::new();
        for reference in self
            .states()
            .filter_map(|st| st.get("externalAuthority").filter(|it| !it.is_null()))
        {
            let text = |field: &str| reference.get(field).and_then(Value::as_str);
            let (Some("group"), Some(id), Some(version)) = (
                text("principalType"),
                text("principalId").filter(|id| !id.is_empty()),
                reference.get("version").and_then(Value::as_u64),
            ) else {
                return Err(unauthorized(format!(
                    "group {group_id}: externalAuthority must reference a group"
                )));
            };
            out.push(ExternalAuthorityCitation {
                group_id: id,
                version,
            });
        }
        Ok(out)
    }

    /// Returns `true` when the bundle's first state cites a non-null `externalAuthority`.
    #[must_use]
    pub(in crate::sync) fn first_state_has_external_authority(self) -> bool {
        self.states()
            .next()
            .and_then(|st| st.get("externalAuthority"))
            .is_some_and(|it| !it.is_null())
    }

    /// Returns `signerUserId` from the bundle's oldest state, if present.
    #[must_use]
    pub(in crate::sync) fn first_signer_user_id(self) -> Option<&'a str> {
        self.states().next()?.get("signerUserId")?.as_str()
    }

    /// Returns `/currentPayload/ciphertext` when present as a string.
    #[must_use]
    pub(in crate::sync) fn payload_ciphertext(self) -> Option<&'a str> {
        self.0
            .pointer("/currentPayload/ciphertext")
            .and_then(Value::as_str)
    }

    /// Returns `(principalType, principalId)` from `currentState`.
    ///
    /// # Errors
    /// Returns [`SyncError::Protocol`] if `currentState` is missing.
    pub(in crate::sync) fn parse_current_principal_identity(
        self,
        label: &str,
    ) -> Result<(Option<&'a str>, Option<&'a str>), SyncError> {
        let cur = self
            .0
            .get("currentState")
            .ok_or_else(|| SyncError::Protocol(format!("{label} bundle missing currentState")))?;
        Ok((
            cur.get("principalType").and_then(Value::as_str),
            cur.get("principalId").and_then(Value::as_str),
        ))
    }

    /// Returns `true` if any state in this bundle matches `expected`.
    #[must_use]
    pub(in crate::sync) fn contains_head(self, expected: &PrincipalHeadRef) -> bool {
        self.states().any(|st| {
            st.get("version").and_then(Value::as_u64) == Some(expected.version)
                && st.get("keyEpoch").and_then(Value::as_u64) == Some(expected.key_epoch)
                && st.get("stateHash").and_then(Value::as_str) == Some(expected.state_hash.as_str())
                && st.get("keyFingerprint").and_then(Value::as_str)
                    == Some(expected.key_fingerprint.as_str())
        })
    }

    /// Returns `(version, prevStateHash)` for each state before the current one.
    #[must_use]
    pub(in crate::sync) fn earlier_state_hashes(self) -> Vec<(i64, String)> {
        let previous = self.0.get("previousStates").and_then(Value::as_array);
        let previous = previous.into_iter().flatten();
        let states = previous.map(|entry| entry.get("state"));
        let states = states.chain([self.0.get("currentState")]);
        (0..)
            .zip(states)
            .filter_map(|(version, state)| {
                let before = state?.get("prevStateHash")?.as_str()?;
                Some((version, before.to_owned()))
            })
            .collect()
    }

    /// Resolves each state's signer `userId`, expected `identityBundleFingerprint`, and
    /// root-signer metadata from the authorizing projection (cited `Admins` state when
    /// `externalAuthority` is present, otherwise the prior state's projection, or v1's own).
    #[must_use]
    pub(in crate::sync) fn parse_signer_identities(
        self,
        admins: Option<&'a OrganizationAdmins>,
    ) -> Vec<BundleSignerIdentity<'a>> {
        let mut entries: Vec<(&Value, Option<&Value>)> = self
            .0
            .get("previousStates")
            .and_then(Value::as_array)
            .into_iter()
            .flatten()
            .filter_map(|e| Some((e.get("state")?, e.get("projection"))))
            .collect();
        if let Some(cur_state) = self.0.get("currentState") {
            entries.push((cur_state, self.0.get("currentProjection")));
        }
        let mut out = Vec::with_capacity(entries.len());
        for (idx, (state, proj)) in entries.iter().enumerate() {
            let Some(uid) = state.get("signerUserId").and_then(Value::as_str) else {
                continue;
            };
            let auth_proj = if let Some(ea) = state
                .get("externalAuthority")
                .filter(|value| value.is_object())
            {
                let ea_hash = ea.get("stateHash").and_then(Value::as_str);
                let ea_ver = ea.get("version").and_then(Value::as_u64);
                admins
                    .and_then(|a| a.history().as_value().get("states"))
                    .and_then(Value::as_array)
                    .and_then(|states| {
                        states.iter().find(|entry| {
                            entry.pointer("/head/stateHash").and_then(Value::as_str) == ea_hash
                                && entry.pointer("/head/version").and_then(Value::as_u64) == ea_ver
                        })
                    })
                    .and_then(|entry| entry.get("projection"))
            } else if idx > 0 {
                entries.get(idx - 1).and_then(|(_, prev)| *prev)
            } else {
                *proj
            };
            let expected_identity_fingerprint = auth_proj
                .and_then(Value::as_array)
                .and_then(|members| {
                    members
                        .iter()
                        .find(|m| m.get("userId").and_then(Value::as_str) == Some(uid))
                })
                .and_then(|m| m.get("identityBundleFingerprint"))
                .and_then(Value::as_str);
            let is_root_signer = state
                .get("signerDeviceId")
                .and_then(Value::as_str)
                .is_some_and(|did| matches!(parse_artifact_signer(did), ArtifactSigner::Root));
            let signer_user_key_fingerprint = state
                .get("signerUserKeyFingerprint")
                .and_then(Value::as_str);
            out.push(BundleSignerIdentity {
                signer_user_id: uid,
                expected_identity_fingerprint,
                is_root_signer,
                signer_user_key_fingerprint,
            });
        }
        out
    }
}

/// Borrowed view over a cryptographically verified principal policy bundle.
#[derive(Debug, Clone, Copy)]
#[repr(transparent)]
pub struct VerifiedPolicyBundleRef<'a>(PolicyBundleWire<'a>);

impl<'a> VerifiedPolicyBundleRef<'a> {
    /// Marks a wire policy bundle as cryptographically verified against its signers and checkpoint.
    #[must_use]
    pub(in crate::sync) const fn from_verified(bundle: PolicyBundleWire<'a>) -> Self {
        Self(bundle)
    }

    /// Wraps a previously verified policy bundle JSON object (for example loaded from a
    /// verified session cache or verified storage row).
    ///
    /// Callers MUST only pass a bundle whose signatures and checkpoint have already been
    /// cryptographically verified; in-crate callers should prefer [`Self::from_verified`].
    #[must_use]
    pub const fn from_verified_json(bundle: &'a Value) -> Self {
        Self(PolicyBundleWire(bundle))
    }

    /// Returns the underlying wire view.
    #[must_use]
    pub(in crate::sync) const fn as_wire(self) -> PolicyBundleWire<'a> {
        self.0
    }

    /// Returns the underlying verified bundle JSON for downstream storage and staging helpers.
    #[must_use]
    pub(in crate::sync) const fn as_value(self) -> &'a Value {
        self.0.0
    }

    /// Extracts `(principalType, principalId, version, keyEpoch, keyFingerprint, stateHash)`
    /// from `currentState` of this verified bundle.
    ///
    /// # Errors
    /// Returns [`SyncError::Protocol`] if `currentState` or any required head field is missing.
    pub(in crate::sync) fn parse_current_head(
        self,
        label: &str,
    ) -> Result<VerifiedPrincipalPolicyHead, SyncError> {
        let cur =
            self.0.0.get("currentState").ok_or_else(|| {
                SyncError::Protocol(format!("{label} bundle missing currentState"))
            })?;
        Ok(VerifiedPrincipalPolicyHead {
            principal_type: cur
                .get("principalType")
                .and_then(Value::as_str)
                .unwrap_or_default()
                .to_owned(),
            principal_id: cur
                .get("principalId")
                .and_then(Value::as_str)
                .unwrap_or_default()
                .to_owned(),
            version: cur
                .get("version")
                .and_then(Value::as_u64)
                .ok_or_else(|| SyncError::Protocol(format!("{label} policy missing version")))?,
            key_epoch: cur
                .get("keyEpoch")
                .and_then(Value::as_u64)
                .ok_or_else(|| SyncError::Protocol(format!("{label} policy missing keyEpoch")))?,
            key_fingerprint: cur
                .get("keyFingerprint")
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty())
                .ok_or_else(|| {
                    SyncError::Protocol(format!("{label} policy missing keyFingerprint"))
                })?
                .to_owned(),
            state_hash: cur
                .get("stateHash")
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty())
                .ok_or_else(|| SyncError::Protocol(format!("{label} policy missing stateHash")))?
                .to_owned(),
        })
    }
}

/// Signer identity and root-key binding extracted from one policy bundle state.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(in crate::sync) struct BundleSignerIdentity<'a> {
    pub(in crate::sync) signer_user_id: &'a str,
    pub(in crate::sync) expected_identity_fingerprint: Option<&'a str>,
    pub(in crate::sync) is_root_signer: bool,
    pub(in crate::sync) signer_user_key_fingerprint: Option<&'a str>,
}

#[cfg(test)]
#[path = "principal_policy_parse_tests.rs"]
mod tests;
