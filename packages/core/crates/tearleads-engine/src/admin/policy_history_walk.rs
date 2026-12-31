//! Internal page-verification walk and wire parsing for principal policy history.

use serde_json::Value;
use tearleads_client::repos::checkpoints::PrincipalPolicyPin;
use tearleads_core::keying::principal::history::{
    HistoryIndex, HistoryPageFailure, HistoryPageInput, verify_history_page,
};
use tearleads_core::keying::principal::history_index_leaf;
use tearleads_core::keying::principal::policy::PolicyChainPrincipal;
use tearleads_core::keying::{
    JsValue, KeyingRefusal, KeyingRefusalKind, KeyingVerificationCode, Obligations, read_artifact,
    read_artifacts,
};

use super::policy_history::VerifiedPolicyAuthority;
use super::policy_types::PrincipalHeadRef;
use super::wire::{opt_u64, req_array, req_non_empty_str, req_obj, req_u64};
use crate::sync::principal_sync::PrincipalPolicySignerKey;
use crate::sync::{
    SyncError, artifact_from_json, artifact_undefined, hex_lower, is_sha256_hex, verify_obligations,
};

/// How often a read started over, by what another operation did meanwhile. Each
/// has its own bound, as only the second one may end in a refusal of the server.
#[derive(Debug, Clone, Copy, Default)]
pub(super) struct Restarts {
    pub(super) checkpoint_moved: u8,
    pub(super) group_read: u8,
}

impl Restarts {
    pub(super) const ZERO: Self = Self {
        checkpoint_moved: 0,
        group_read: 0,
    };
}

/// Closed local-prefix origin for one [`HistoryWalkState`].
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum PrefixBase {
    /// Walking from genesis with no existing damaged prefix to overwrite.
    Fresh,
    /// Walking from genesis to overwrite an existing damaged or legacy v1 prefix.
    ReplaceRejected,
    /// Resumed from a cryptographically verified local format-v2 prefix holding `leaves` entries.
    Resumed { leaves: usize },
}

impl PrefixBase {
    pub(super) const fn replaces_rejected(self) -> bool {
        matches!(self, Self::ReplaceRejected)
    }

    pub(super) const fn persisted_leaves(self) -> usize {
        match self {
            Self::Resumed { leaves } => leaves,
            Self::Fresh | Self::ReplaceRejected => 0,
        }
    }

    /// Resets to a fresh walk from genesis while preserving whether a damaged
    /// prefix row must be overwritten on commit.
    pub(super) const fn reset_to_genesis(self) -> Self {
        match self {
            Self::ReplaceRejected => Self::ReplaceRejected,
            Self::Fresh | Self::Resumed { .. } => Self::Fresh,
        }
    }
}

pub(super) struct HistoryWalkState {
    pub(super) previous_entry: Option<Value>,
    pub(super) latest_authority: Option<PrincipalHeadRef>,
    pub(super) index: HistoryIndex,
    pub(super) leaf_entries: Vec<(String, Value)>,
    pub(super) prefix_base: PrefixBase,
    pub(super) pages_fetched: usize,
}

impl HistoryWalkState {
    pub(super) fn new() -> Self {
        Self::with_base(PrefixBase::Fresh)
    }

    pub(super) fn with_base(prefix_base: PrefixBase) -> Self {
        Self {
            previous_entry: None,
            latest_authority: None,
            index: HistoryIndex::default(),
            leaf_entries: Vec::new(),
            prefix_base,
            pages_fetched: 0,
        }
    }

    pub(super) fn resumed_from(
        resumed: super::policy_history_resume::ResumedVerifiedHistory,
    ) -> Self {
        let leaves = resumed.leaf_entries.len();
        let previous_entry = resumed.leaf_entries.last().map(|(_, entry)| entry.clone());
        Self {
            previous_entry,
            latest_authority: resumed.latest_authority,
            index: HistoryIndex::of(resumed.frontier),
            leaf_entries: resumed.leaf_entries,
            prefix_base: PrefixBase::Resumed { leaves },
            pages_fetched: 0,
        }
    }
}

pub(super) struct VerifiedPageSlice {
    pub(super) entries: Vec<Value>,
    pub(super) next_after_version: Option<u64>,
    pub(super) current_state: Value,
    pub(super) current_projection: Value,
    pub(super) current_grants: Value,
    pub(super) current_payload: Option<Value>,
    pub(super) current_member_envelopes: Option<Value>,
}

impl VerifiedPageSlice {
    pub(super) fn state_hash(&self) -> Result<String, SyncError> {
        extract_state_hash(&self.current_state)
    }
}

pub(super) struct WalkPageContext<'a> {
    pub(super) principal_type: &'a str,
    pub(super) principal_id: &'a str,
    pub(super) signers: &'a [PrincipalPolicySignerKey],
    pub(super) external_authority: Option<&'a VerifiedPolicyAuthority>,
    pub(super) expected_references: &'a [PrincipalHeadRef],
    pub(super) checkpoint_json: Option<&'a Value>,
    pub(super) more: bool,
}

pub(super) fn walk_and_verify_page(
    walk: &mut HistoryWalkState,
    page: &VerifiedPageSlice,
    ctx: &WalkPageContext<'_>,
) -> Result<(), SyncError> {
    let entries = &page.entries;
    if entries.is_empty() {
        return Err(SyncError::protocol(
            "principal history page contained zero entries",
        ));
    }
    let prev_art = opt_artifact(walk.previous_entry.as_ref())?;
    let latest_auth_json = walk
        .latest_authority
        .as_ref()
        .map(PrincipalHeadRef::to_json);
    let auth_art = opt_artifact(latest_auth_json.as_ref())?;
    let entries_art = artifact_from_json(&Value::Array(entries.clone()))?;
    let signers_art = artifact_from_json(&Value::Array(
        ctx.signers
            .iter()
            .map(|s| crate::json_obj! { "userId": &s.user_id, "signingKeyFingerprint": &s.signing_key_fingerprint })
            .collect(),
    ))?;
    let ext_art = opt_artifact(
        ctx.external_authority
            .map(VerifiedPolicyAuthority::as_value),
    )?;
    let refs_art = if ctx.expected_references.is_empty() {
        artifact_undefined()
    } else {
        artifact_from_json(&Value::Array(
            ctx.expected_references
                .iter()
                .map(PrincipalHeadRef::to_json)
                .collect(),
        ))?
    };
    let cp_art = opt_artifact(ctx.checkpoint_json)?;

    let has_prev = walk.previous_entry.is_some();
    let has_auth = walk.latest_authority.is_some();
    let has_cp = ctx.checkpoint_json.is_some();
    let pks: Vec<Vec<u8>> = ctx
        .signers
        .iter()
        .map(|s| s.signing_public_key.clone())
        .collect();
    let mut obligations = Obligations::new();
    let index_clone = walk.index.clone();

    let accepted = read_artifacts(
        [
            (Some(&prev_art), "previous"),
            (Some(&auth_art), "latestAuthority"),
            (Some(&entries_art), "entries"),
            (Some(&signers_art), "signers"),
            (Some(&ext_art), "externalAuthority"),
            (Some(&refs_art), "references"),
            (Some(&cp_art), "checkpoint"),
        ],
        |[
            prev_js,
            auth_js,
            entries_js,
            signers_js,
            ext_js,
            refs_js,
            cp_js,
        ]| {
            let entry_vec: Vec<JsValue<'_>> = entries_js
                .as_array()
                .map(|arr| arr.iter().collect())
                .unwrap_or_default();
            let input = HistoryPageInput {
                principal: PolicyChainPrincipal {
                    principal_type: Some(ctx.principal_type),
                    principal_id: Some(ctx.principal_id),
                },
                previous: has_prev.then_some(prev_js),
                latest_authority: has_auth.then_some(auth_js),
                entries: Some(&entry_vec),
                signers: signers_js,
                signer_public_keys: &pks,
                detached_signer_keys: None,
                external_authority: ext_js,
                references: refs_js,
                checkpoint: has_cp.then_some(cp_js),
                index: Some(index_clone),
                more: ctx.more,
            };
            verify_history_page(&input, &mut obligations).map_err(|err| match err {
                HistoryPageFailure::Malformed(m) => KeyingRefusal::verification(
                    KeyingVerificationCode::InvalidShape,
                    format!("malformed history state: {}", m.0),
                ),
                HistoryPageFailure::Refused(r) => r.refusal,
            })
        },
    )??;
    verify_obligations(&obligations)?;
    record_verified_page_entries(
        walk,
        page,
        accepted.walk.latest_authority_entry,
        accepted.index,
    )
}

fn record_verified_page_entries(
    walk: &mut HistoryWalkState,
    page: &VerifiedPageSlice,
    latest_authority_entry: Option<usize>,
    next_index: Option<HistoryIndex>,
) -> Result<(), SyncError> {
    for (idx, entry) in page.entries.iter().enumerate() {
        let state_val = entry
            .get("state")
            .ok_or_else(|| SyncError::protocol("verified history entry missing state"))?;
        let state_art = artifact_from_json(state_val)?;
        let leaf = read_artifact(Some(&state_art), "state", history_index_leaf)??;
        walk.leaf_entries.push((hex_lower(&leaf), entry.clone()));
        if latest_authority_entry == Some(idx) {
            let ea = state_val
                .get("externalAuthority")
                .filter(|v| v.is_object())
                .ok_or_else(|| {
                    SyncError::protocol("verified history entry missing externalAuthority")
                })?;
            walk.latest_authority = Some(PrincipalHeadRef::from_json(ea)?);
        }
    }
    walk.previous_entry = page.entries.last().cloned();
    if let Some(index) = next_index {
        walk.index = index;
    }
    walk.pages_fetched += 1;
    Ok(())
}

pub(super) fn parse_policy_page(
    body: &Value,
    expected_after: u64,
) -> Result<VerifiedPageSlice, SyncError> {
    let ctx = "principal_policy_page";
    let root = req_obj(body, ctx)?;
    let current_state = root
        .get("currentState")
        .filter(|v| v.is_object())
        .cloned()
        .ok_or_else(|| SyncError::protocol("principal_policy_page missing currentState"))?;
    let current_projection = root
        .get("currentProjection")
        .filter(|v| v.is_array())
        .cloned()
        .ok_or_else(|| SyncError::protocol("principal_policy_page missing currentProjection"))?;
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

pub(super) fn validate_principal_kind(principal_type: &str) -> Result<(), SyncError> {
    if principal_type == "organization" || principal_type == "group" {
        Ok(())
    } else {
        Err(SyncError::Protocol(format!(
            "unsupported principal_type '{principal_type}'"
        )))
    }
}

pub(super) fn checkpoint_to_json(pin: &PrincipalPolicyPin) -> Option<Value> {
    match pin {
        PrincipalPolicyPin::Pinned {
            version,
            state_hash,
            ..
        } => Some(crate::json_obj! { "version": version, "stateHash": state_hash }),
        PrincipalPolicyPin::OwnerOnly => None,
    }
}

/// If `err` is `MissingDependency`, checks `page` against the local checkpoint
/// first so an unpinned signer ID cannot mask an equivocation or rollback of an
/// already-checkpointed principal. Returns `Ok(true)` when `err` remains a
/// `MissingDependency` with no checkpoint contradiction.
pub(super) fn check_missing_signer_against_checkpoint(
    err: &SyncError,
    pin: &PrincipalPolicyPin,
    after_version: u64,
    page: &VerifiedPageSlice,
) -> Result<bool, SyncError> {
    if !matches!(
        err,
        SyncError::Keying(KeyingRefusal {
            kind: KeyingRefusalKind::Verification(KeyingVerificationCode::MissingDependency),
            ..
        })
    ) {
        return Ok(false);
    }
    let PrincipalPolicyPin::Pinned {
        version: cp_ver_i64,
        state_hash: cp_hash,
        ..
    } = pin
    else {
        return Ok(true);
    };
    let Ok(cp_ver) = u64::try_from(*cp_ver_i64) else {
        return Ok(true);
    };
    if let Some(head_ver) = page.current_state.get("version").and_then(Value::as_u64) {
        if head_ver < cp_ver {
            return Err(SyncError::Keying(KeyingRefusal::verification(
                KeyingVerificationCode::Rollback,
                format!(
                    "principal history head version {head_ver} predates local checkpoint version {cp_ver}"
                ),
            )));
        }
        if head_ver == cp_ver
            && page.current_state.get("stateHash").and_then(Value::as_str) != Some(cp_hash.as_str())
        {
            return Err(SyncError::Keying(KeyingRefusal::verification(
                KeyingVerificationCode::Equivocation,
                format!(
                    "principal history head at version {cp_ver} contradicts local checkpoint hash"
                ),
            )));
        }
    }
    let mut matched_cp = false;
    let mut max_entry_ver = 0_u64;
    for entry in &page.entries {
        let Some(state) = entry.get("state") else {
            continue;
        };
        let Some(ver) = state.get("version").and_then(Value::as_u64) else {
            continue;
        };
        max_entry_ver = max_entry_ver.max(ver);
        if ver == cp_ver {
            if state.get("stateHash").and_then(Value::as_str) != Some(cp_hash.as_str()) {
                return Err(SyncError::Keying(KeyingRefusal::verification(
                    KeyingVerificationCode::Equivocation,
                    format!(
                        "principal history entry at version {cp_ver} contradicts local checkpoint hash"
                    ),
                )));
            }
            matched_cp = true;
        }
    }
    if after_version < cp_ver && max_entry_ver >= cp_ver && !matched_cp {
        return Err(SyncError::Keying(KeyingRefusal::verification(
            KeyingVerificationCode::Equivocation,
            format!("principal history skipped local checkpoint version {cp_ver}"),
        )));
    }
    if page.next_after_version.is_none() && max_entry_ver > 0 && max_entry_ver < cp_ver {
        return Err(SyncError::Keying(KeyingRefusal::verification(
            KeyingVerificationCode::Rollback,
            format!(
                "principal history final version {max_entry_ver} predates local checkpoint version {cp_ver}"
            ),
        )));
    }
    Ok(true)
}

pub(super) fn extract_state_hash(state: &Value) -> Result<String, SyncError> {
    let obj = req_obj(state, "principal_state")?;
    let hash = req_non_empty_str(obj, "stateHash", "principal_state")?;
    if !is_sha256_hex(&hash) {
        return Err(SyncError::protocol(
            "principal_state.stateHash is not 64-hex",
        ));
    }
    Ok(hash)
}

pub(super) fn parse_head_from_state(state: &Value) -> Result<PrincipalHeadRef, SyncError> {
    let ctx = "principal_state";
    let obj = req_obj(state, ctx)?;
    Ok(PrincipalHeadRef {
        principal_type: req_non_empty_str(obj, "principalType", ctx)?,
        principal_id: req_non_empty_str(obj, "principalId", ctx)?,
        version: req_u64(obj, "version", ctx)?,
        key_epoch: req_u64(obj, "keyEpoch", ctx)?,
        state_hash: extract_state_hash(state)?,
        key_fingerprint: req_non_empty_str(obj, "keyFingerprint", ctx)?,
    })
}

fn opt_artifact(value: Option<&Value>) -> Result<tearleads_proto::v1::ArtifactJson, SyncError> {
    match value {
        Some(v) => artifact_from_json(v),
        None => Ok(artifact_undefined()),
    }
}
