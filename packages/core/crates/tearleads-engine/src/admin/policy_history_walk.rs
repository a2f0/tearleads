//! Internal page-verification walk and wire parsing for principal policy history.

use serde_json::Value;
use tearleads_client::repos::checkpoints::PrincipalPolicyPin;
use tearleads_core::keying::principal::history::{
    HistoryIndex, HistoryPageAccepted, HistoryPageFailure, HistoryPageInput, verify_history_page,
};
use tearleads_core::keying::principal::history_index_leaf;
use tearleads_core::keying::principal::policy::PolicyChainPrincipal;
use tearleads_core::keying::{
    JsValue, KeyingRefusal, KeyingRefusalKind, KeyingResult, KeyingVerificationCode, Obligations,
    read_artifact, read_artifacts,
};

use super::policy_history::VerifiedPolicyAuthority;
use super::policy_history::parse::extract_state_hash;
use super::policy_types::PrincipalHeadRef;
use crate::sync::principal_sync::PrincipalPolicySignerKey;
use crate::sync::{
    SyncError, artifact_from_json, hex_lower, opt_artifact, signers_to_json, verify_obligations,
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
    /// Walking from genesis to overwrite an existing damaged prefix.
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

/// A run of history entries, and what its verifier holds before it.
pub(crate) struct HistoryRun<'a> {
    pub(crate) principal_type: &'a str,
    pub(crate) principal_id: &'a str,
    /// The entry accepted last.
    pub(crate) previous: Option<&'a Value>,
    /// The head that the last entry with an external authority cites.
    pub(crate) latest_authority: Option<&'a PrincipalHeadRef>,
    pub(crate) entries: &'a [Value],
    pub(crate) signers: &'a [PrincipalPolicySignerKey],
    pub(crate) external_authority: Option<&'a VerifiedPolicyAuthority>,
    /// Heads that the history has to hold.
    pub(crate) references: &'a [PrincipalHeadRef],
    pub(crate) checkpoint: Option<&'a Value>,
    pub(crate) index: Option<HistoryIndex>,
    /// Whether another run follows.
    pub(crate) more: bool,
}

/// Verifies everything about `run` except its signatures, which are in the returned
/// obligations. The run is accepted only when both they and the result hold.
pub(crate) fn verify_history_run(
    run: HistoryRun<'_>,
) -> Result<(Obligations, KeyingResult<HistoryPageAccepted>), SyncError> {
    let authority = run.latest_authority.map(PrincipalHeadRef::to_json);
    let references = (!run.references.is_empty()).then(|| {
        Value::Array(
            run.references
                .iter()
                .map(PrincipalHeadRef::to_json)
                .collect(),
        )
    });
    let previous_art = opt_artifact(run.previous)?;
    let authority_art = opt_artifact(authority.as_ref())?;
    let entries_art = artifact_from_json(&Value::Array(run.entries.to_vec()))?;
    let signers_art = artifact_from_json(&signers_to_json(run.signers))?;
    let external_art = opt_artifact(
        run.external_authority
            .map(VerifiedPolicyAuthority::as_value),
    )?;
    let references_art = opt_artifact(references.as_ref())?;
    let checkpoint_art = opt_artifact(run.checkpoint)?;
    let signer_public_keys: Vec<Vec<u8>> = run
        .signers
        .iter()
        .map(|signer| signer.signing_public_key.clone())
        .collect();
    let mut obligations = Obligations::new();
    let accepted = read_artifacts(
        [
            (Some(&previous_art), "previous"),
            (Some(&authority_art), "latestAuthority"),
            (Some(&entries_art), "entries"),
            (Some(&signers_art), "signers"),
            (Some(&external_art), "externalAuthority"),
            (Some(&references_art), "references"),
            (Some(&checkpoint_art), "checkpoint"),
        ],
        |[
            previous,
            latest_authority,
            entries,
            signers,
            external_authority,
            references,
            checkpoint,
        ]| {
            let entries: Vec<JsValue<'_>> = entries
                .as_array()
                .map(|entries| entries.iter().collect())
                .unwrap_or_default();
            let input = HistoryPageInput {
                principal: PolicyChainPrincipal {
                    principal_type: Some(run.principal_type),
                    principal_id: Some(run.principal_id),
                },
                previous: run.previous.is_some().then_some(previous),
                latest_authority: run.latest_authority.is_some().then_some(latest_authority),
                entries: Some(&entries),
                signers,
                signer_public_keys: &signer_public_keys,
                detached_signer_keys: None,
                external_authority,
                references,
                checkpoint: run.checkpoint.is_some().then_some(checkpoint),
                index: run.index,
                more: run.more,
            };
            verify_history_page(&input, &mut obligations).map_err(|err| match err {
                HistoryPageFailure::Malformed(m) => KeyingRefusal::verification(
                    KeyingVerificationCode::InvalidShape,
                    format!("malformed history state: {}", m.0),
                ),
                HistoryPageFailure::Refused(r) => r.refusal,
            })
        },
    )?;
    Ok((obligations, accepted))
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
    let (obligations, accepted) = verify_history_run(HistoryRun {
        principal_type: ctx.principal_type,
        principal_id: ctx.principal_id,
        previous: walk.previous_entry.as_ref(),
        latest_authority: walk.latest_authority.as_ref(),
        entries,
        signers: ctx.signers,
        external_authority: ctx.external_authority,
        references: ctx.expected_references,
        checkpoint: ctx.checkpoint_json,
        index: Some(walk.index.clone()),
        more: ctx.more,
    })?;
    let accepted = accepted?;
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

pub(super) fn validate_principal_kind(principal_type: &str) -> Result<(), SyncError> {
    if principal_type == "organization" || principal_type == "group" {
        Ok(())
    } else {
        Err(SyncError::Protocol(format!(
            "unsupported principal_type '{principal_type}'"
        )))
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
