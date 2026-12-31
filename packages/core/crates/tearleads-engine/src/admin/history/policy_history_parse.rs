//! Wire-JSON boundary types and parsers for principal and organization policy
//! history reads, bundles, and incremental resume verification.

use serde_json::Value;
use tearleads_core::keying::principal::principal_state_payload_ciphertext_hash;

use crate::admin::policy_history_org::{
    OrganizationDirectoryPayloadEvidence, OrganizationPolicyHistoryPage, PolicyHistorySource,
};
use crate::admin::policy_history_walk::VerifiedPageSlice;
use crate::admin::policy_types::{PrincipalHeadRef, parse_organization_authority_descriptor};
use crate::admin::wire::{opt_u64, req_array, req_non_empty_str, req_obj, req_u64};
use crate::sync::{SyncError, artifact_from_json, artifact_undefined, hex_lower, is_sha256_hex};

/// Unverified HTTP JSON body returned by `GET /principals/{type}/{id}/policy`
/// or `GET /principals/history`.
#[derive(Debug, Clone, Copy)]
#[repr(transparent)]
pub(in crate::admin) struct PolicyPageWire<'a>(&'a Value);

impl<'a> PolicyPageWire<'a> {
    /// Parses the policy page wire payload and verifies `historyPage.afterVersion`.
    pub(in crate::admin) fn parse_page(
        self,
        expected_after: u64,
    ) -> Result<VerifiedPageSlice, SyncError> {
        let ctx = "principal_policy_page";
        let root = req_obj(self.0, ctx)?;
        let current_state = root
            .get("currentState")
            .filter(|v| v.is_object())
            .cloned()
            .ok_or_else(|| SyncError::protocol("principal_policy_page missing currentState"))?;
        let current_projection = root
            .get("currentProjection")
            .filter(|v| v.is_array())
            .cloned()
            .ok_or_else(|| {
                SyncError::protocol("principal_policy_page missing currentProjection")
            })?;
        let current_grants = root
            .get("currentGrants")
            .filter(|v| v.is_array())
            .cloned()
            .ok_or_else(|| SyncError::protocol("principal_policy_page missing currentGrants"))?;
        let prev_arr = req_array(root, "previousStates", ctx)?;
        let next_after_version = match root.get("historyPage") {
            Some(hp_val) if !hp_val.is_null() => {
                let hp = req_obj(hp_val, "principal_policy_page.historyPage")?;
                let after = req_u64(hp, "afterVersion", "historyPage")?;
                if after != expected_after {
                    return Err(SyncError::Protocol(format!(
                        "historyPage.afterVersion {after} != requested {expected_after}"
                    )));
                }
                opt_u64(hp, "nextAfterVersion", "historyPage")?
            }
            _ => None,
        };
        let current_payload = root
            .get("currentPayload")
            .filter(|v| v.is_object())
            .cloned();
        let current_member_envelopes = root
            .get("currentMemberEnvelopes")
            .filter(|v| v.is_object())
            .cloned();
        let mut entries: Vec<Value> = prev_arr.to_vec();
        if next_after_version.is_none() {
            entries.push(crate::json_obj! {
                "state": &current_state,
                "projection": &current_projection,
                "grants": &current_grants,
            });
        }
        Ok(VerifiedPageSlice {
            entries,
            next_after_version,
            current_state,
            current_projection,
            current_grants,
            current_payload,
            current_member_envelopes,
        })
    }

    /// Whether the wire response carried a non-null `historyPage` cursor block.
    #[must_use]
    pub(in crate::admin) fn has_history_page(self) -> bool {
        !self.0.get("historyPage").is_none_or(Value::is_null)
    }

    /// Wraps an unverified HTTP JSON body for principal policy page parsing.
    #[must_use]
    pub(in crate::admin) const fn from_wire(body: &'a Value) -> Self {
        Self(body)
    }
}

/// Unverified HTTP JSON body returned by `GET /organizations/{id}/policy-history`.
#[derive(Debug, Clone, Copy)]
#[repr(transparent)]
pub(in crate::admin) struct OrgHistoryPageWire<'a>(&'a Value);

impl<'a> OrgHistoryPageWire<'a> {
    /// Parses wire framing for one page of organization policy history.
    pub(in crate::admin) fn parse_page(
        self,
        expected_org_id: &str,
        expected_state_hash: &str,
        expected_before: Option<u64>,
        expected_after: Option<u64>,
    ) -> Result<OrganizationPolicyHistoryPage, SyncError> {
        let ctx = "org_policy_history";
        let root = req_obj(self.0, ctx)?;
        let org_id = req_non_empty_str(root, "organizationId", ctx)?;
        if org_id != expected_org_id {
            return Err(SyncError::Protocol(format!(
                "org_policy_history organizationId '{org_id}' != '{expected_org_id}'"
            )));
        }
        let state_hash = req_non_empty_str(root, "stateHash", ctx)?;
        if state_hash != expected_state_hash {
            return Err(SyncError::protocol(
                "org_policy_history stateHash does not match requested pin",
            ));
        }
        let before_version = req_u64(root, "beforeVersion", ctx)?;
        if before_version < 2 {
            return Err(SyncError::protocol(
                "org_policy_history beforeVersion must be >= 2",
            ));
        }
        if let Some(req_bv) = expected_before
            && before_version != req_bv
        {
            return Err(SyncError::Protocol(format!(
                "org_policy_history beforeVersion {before_version} != requested {req_bv}"
            )));
        }
        let next_before_version = opt_u64(root, "nextBeforeVersion", ctx)?;
        if let Some(nbv) = next_before_version
            && (nbv < 2 || nbv >= before_version)
        {
            return Err(SyncError::Protocol(format!(
                "org_policy_history nextBeforeVersion {nbv} invalid relative to {before_version}"
            )));
        }

        let ev_val = root
            .get("evidence")
            .ok_or_else(|| SyncError::protocol("org_policy_history missing evidence"))?;
        let ev = req_obj(ev_val, "org_policy_history.evidence")?;
        let organization_source = match ev.get("organization") {
            None | Some(Value::Null) => None,
            Some(v) => {
                let src = parse_history_source(v, "organization")?;
                if src.head.principal_id != expected_org_id
                    || src.head.state_hash != expected_state_hash
                {
                    return Err(SyncError::protocol(
                        "org_policy_history organization source mismatches requested pin",
                    ));
                }
                Some(src)
            }
        };
        let payloads_arr = req_array(ev, "organizationPayloads", "org_policy_history.evidence")?;
        let organization_payloads = payloads_arr
            .iter()
            .map(|item| {
                parse_organization_payload_evidence(
                    item,
                    expected_org_id,
                    before_version,
                    expected_after,
                )
            })
            .collect::<Result<Vec<_>, SyncError>>()?;
        let groups_arr = req_array(ev, "groups", "org_policy_history.evidence")?;
        let mut group_sources = Vec::with_capacity(groups_arr.len());
        for item in groups_arr {
            group_sources.push(parse_history_source(item, "group")?);
        }

        Ok(OrganizationPolicyHistoryPage {
            organization_id: org_id,
            state_hash,
            before_version,
            next_before_version,
            organization_source,
            organization_payloads,
            group_sources,
        })
    }

    /// Wraps an unverified HTTP JSON body for organization history page parsing.
    #[must_use]
    pub(in crate::admin) const fn from_wire(body: &'a Value) -> Self {
        Self(body)
    }
}

fn parse_organization_payload_evidence(
    item: &Value,
    expected_org_id: &str,
    before_version: u64,
    expected_after: Option<u64>,
) -> Result<OrganizationDirectoryPayloadEvidence, SyncError> {
    let obj = req_obj(item, "org_policy_history.organizationPayloads.item")?;
    let ref_val = obj
        .get("reference")
        .ok_or_else(|| SyncError::protocol("organizationPayload missing reference"))?;
    let reference = PrincipalHeadRef::from_json(ref_val)?;
    if reference.principal_type != "organization"
        || reference.principal_id != expected_org_id
        || reference.version >= before_version
        || expected_after.is_some_and(|after| reference.version <= after)
    {
        return Err(SyncError::Protocol(
            "organizationPayload reference outside target organization or beforeVersion window"
                .to_owned(),
        ));
    }
    let payload_val = obj
        .get("payload")
        .ok_or_else(|| SyncError::protocol("organizationPayload missing payload"))?;
    let payload_obj = req_obj(payload_val, "org_policy_history.payload")?;
    let ciphertext = req_non_empty_str(payload_obj, "ciphertext", "payload")?;
    let ciphertext_hash = hex_lower(&principal_state_payload_ciphertext_hash(&ciphertext));
    let descriptor = parse_organization_authority_descriptor(&ciphertext)?;
    if descriptor.organization_id != expected_org_id {
        return Err(SyncError::protocol(
            "organizationPayload descriptor organizationId mismatch",
        ));
    }
    Ok(OrganizationDirectoryPayloadEvidence {
        reference,
        ciphertext,
        ciphertext_hash,
        descriptor,
    })
}

fn parse_history_source(
    value: &Value,
    expected_principal_type: &str,
) -> Result<PolicyHistorySource, SyncError> {
    let ctx = "policy_history_source";
    let obj = req_obj(value, ctx)?;
    let head_val = obj
        .get("head")
        .ok_or_else(|| SyncError::protocol("policy_history_source missing head"))?;
    let head = PrincipalHeadRef::from_json(head_val)?;
    if head.principal_type != expected_principal_type {
        return Err(SyncError::Protocol(format!(
            "policy_history_source expected principalType '{expected_principal_type}', got '{}'",
            head.principal_type
        )));
    }
    let grant = req_non_empty_str(obj, "grant", ctx)?;
    Ok(PolicyHistorySource { head, grant })
}

/// Borrowed wire parts of a principal's current policy bundle awaiting
/// cryptographic binding against `state`'s payload and envelope roots.
#[derive(Debug, Clone, Copy)]
pub(crate) struct CurrentBundlePartsWire<'a> {
    /// Signed current state JSON object.
    pub(crate) state: &'a Value,
    /// Current projection array JSON.
    pub(crate) projection: &'a Value,
    /// Current grants array JSON.
    pub(crate) grants: &'a Value,
    /// Optional encrypted payload object.
    pub(crate) payload: Option<&'a Value>,
    /// Optional member-envelopes wrapper object.
    pub(crate) member_envelopes: Option<&'a Value>,
}

/// Borrowed current bundle JSON ready for `principal_history_prefixes.current_json`
/// encoding, obtained either from [`crate::admin::policy_history_bundle::VerifiedCurrentBundle::as_bundle_ref`]
/// or from a caller-supplied [`crate::admin::policy_history_index_write::PersistPolicyHistoryIndexInput`].
#[derive(Debug, Clone, Copy)]
#[repr(transparent)]
pub(in crate::admin) struct CurrentBundleRef<'a>(&'a Value);

impl<'a> CurrentBundleRef<'a> {
    /// Exposes the underlying bundle JSON value for canonical encoding.
    #[must_use]
    pub(in crate::admin) const fn as_value(self) -> &'a Value {
        self.0
    }

    /// Wraps a `current_bundle` reference at the `PersistPolicyHistoryIndexInput`
    /// or `VerifiedCurrentBundle` boundary.
    #[must_use]
    pub(in crate::admin) const fn from_persisted_input(bundle: &'a Value) -> Self {
        Self(bundle)
    }
}

/// Borrowed slice of `{ state, projection, grants }` principal history entries
/// (either walked from verified pages or parsed from local storage prior to
/// `check_covered_by_state`).
#[derive(Debug, Clone, Copy)]
#[repr(transparent)]
pub(in crate::admin) struct HistoryEntriesRef<'a>(&'a [Value]);

impl<'a> HistoryEntriesRef<'a> {
    /// Exposes the underlying entry slice.
    #[must_use]
    pub(in crate::admin) const fn as_slice(self) -> &'a [Value] {
        self.0
    }

    /// Wraps a slice of `{ state, projection, grants }` history entries.
    #[must_use]
    pub(in crate::admin) const fn from_entries(entries: &'a [Value]) -> Self {
        Self(entries)
    }
}

/// Borrowed single `{ state, projection, grants }` history entry for leaf-hash
/// indexing inside [`crate::admin::policy_history_index_write`].
#[derive(Debug, Clone, Copy)]
#[repr(transparent)]
pub(in crate::admin) struct HistoryEntryRef<'a>(&'a Value);

impl<'a> HistoryEntryRef<'a> {
    /// Extracts the `state` JSON object of this entry.
    pub(in crate::admin) fn state(self) -> Result<&'a Value, SyncError> {
        self.0
            .get("state")
            .ok_or_else(|| SyncError::protocol("verified history entry missing state"))
    }

    /// Wraps one `{ state, projection, grants }` entry.
    #[must_use]
    pub(in crate::admin) const fn from_entry(entry: &'a Value) -> Self {
        Self(entry)
    }
}

/// Unverified entry JSON read from `principal_history_entries` before
/// leaf-hash and chain-link verification in [`crate::admin::policy_history_resume`].
#[derive(Debug, Clone, Copy)]
#[repr(transparent)]
pub(in crate::admin) struct StoredHistoryEntryWire<'a>(&'a Value);

impl<'a> StoredHistoryEntryWire<'a> {
    /// Underlying stored JSON value being checked against its Merkle leaf.
    #[must_use]
    pub(in crate::admin) const fn as_value(self) -> &'a Value {
        self.0
    }

    /// Extracts the `state` field if present.
    #[must_use]
    pub(in crate::admin) fn state(self) -> Option<&'a Value> {
        self.0.get("state")
    }

    /// Wraps a freshly parsed SQLite history entry prior to verification.
    #[must_use]
    pub(in crate::admin) const fn from_storage(entry: &'a Value) -> Self {
        Self(entry)
    }
}

/// Merkle-verified entry from `ResumedVerifiedHistory::leaf_entries`.
#[derive(Debug, Clone, Copy)]
#[repr(transparent)]
pub(in crate::admin) struct StoredHistoryEntryRef<'a>(&'a Value);

impl<'a> StoredHistoryEntryRef<'a> {
    /// Extracts the verified entry's `state.stateHash` string, if present.
    #[must_use]
    pub(in crate::admin) fn state_hash(self) -> Option<&'a str> {
        self.0.pointer("/state/stateHash").and_then(Value::as_str)
    }

    /// Wraps a Merkle-verified resumed history entry.
    #[must_use]
    pub(in crate::admin) const fn from_resumed(entry: &'a Value) -> Self {
        Self(entry)
    }
}

/// Unverified wire history entry slice checked against a Merkle-verified prefix.
#[derive(Debug, Clone, Copy)]
#[repr(transparent)]
pub(crate) struct WireHistoryEntriesRef<'a>(&'a [Value]);

impl<'a> WireHistoryEntriesRef<'a> {
    /// Returns the number of wire entries in the slice.
    #[must_use]
    pub(in crate::admin) const fn len(self) -> usize {
        self.0.len()
    }

    /// Returns the wrapped wire entry at `index`, if in bounds.
    #[must_use]
    pub(in crate::admin) fn get(self, index: usize) -> Option<WireHistoryEntryRef<'a>> {
        self.0.get(index).map(WireHistoryEntryRef::from_wire)
    }

    /// Wraps unverified wire entries for prefix overlap comparison.
    #[must_use]
    pub(crate) const fn from_wire(entries: &'a [Value]) -> Self {
        Self(entries)
    }
}

/// Single unverified wire history entry checked against a Merkle-verified leaf.
#[derive(Debug, Clone, Copy)]
#[repr(transparent)]
pub(in crate::admin) struct WireHistoryEntryRef<'a>(&'a Value);

impl<'a> WireHistoryEntryRef<'a> {
    /// Underlying unverified wire JSON value.
    #[must_use]
    pub(in crate::admin) const fn as_value(self) -> &'a Value {
        self.0
    }

    /// Wraps a single unverified wire entry.
    #[must_use]
    pub(in crate::admin) const fn from_wire(entry: &'a Value) -> Self {
        Self(entry)
    }
}

fn state_hash_from_obj(obj: &serde_json::Map<String, Value>) -> Result<String, SyncError> {
    let hash = req_non_empty_str(obj, "stateHash", "principal_state")?;
    if !is_sha256_hex(&hash) {
        return Err(SyncError::protocol(
            "principal_state.stateHash is not 64-hex",
        ));
    }
    Ok(hash)
}

/// Parses and validates `stateHash` (64-hex) from a principal policy `state` JSON object.
pub(in crate::admin) fn extract_state_hash(state: &Value) -> Result<String, SyncError> {
    state_hash_from_obj(req_obj(state, "principal_state")?)
}

/// Parses a [`PrincipalHeadRef`] from a principal policy `state` JSON object.
#[inline(never)]
pub(in crate::admin) fn parse_head_from_state(
    state: &Value,
) -> Result<PrincipalHeadRef, SyncError> {
    let ctx = "principal_state";
    let obj = req_obj(state, ctx)?;
    Ok(PrincipalHeadRef {
        principal_type: req_non_empty_str(obj, "principalType", ctx)?,
        principal_id: req_non_empty_str(obj, "principalId", ctx)?,
        version: req_u64(obj, "version", ctx)?,
        key_epoch: req_u64(obj, "keyEpoch", ctx)?,
        state_hash: state_hash_from_obj(obj)?,
        key_fingerprint: req_non_empty_str(obj, "keyFingerprint", ctx)?,
    })
}

/// Converts an optional JSON value into a keying artifact (or `undefined` when `None`).
pub(in crate::admin) fn opt_artifact(
    value: Option<&Value>,
) -> Result<tearleads_proto::v1::ArtifactJson, SyncError> {
    match value {
        Some(v) => artifact_from_json(v),
        None => Ok(artifact_undefined()),
    }
}

#[cfg(test)]
#[path = "policy_history_parse_tests.rs"]
mod tests;
