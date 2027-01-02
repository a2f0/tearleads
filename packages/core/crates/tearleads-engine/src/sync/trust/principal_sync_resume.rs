//! Incremental bundle verification over a Merkle-verified local prefix for
//! [`crate::sync::steps::policy::step_policy_warmup::GroupPolicyWarmupStep`].

use tearleads_client::repos::checkpoints::{PrincipalPolicyCheckpoint, PrincipalPolicyPin};

use crate::admin::policy_history::parse::{CurrentBundlePartsWire, WireHistoryEntriesRef};
use crate::admin::policy_history_bundle::verify_and_build_current_bundle;
use crate::admin::policy_history_resume::{
    ResumedVerifiedHistory, checkpoint_allows_resume, citations_allowed_by_authority,
};
use crate::admin::policy_history_walk::{HistoryRun, verify_history_run};
use crate::admin::policy_types::PrincipalHeadRef;
use crate::sync::trust::organization_admins::OrganizationAdmins;
use crate::sync::trust::parse::principal_policy_parse::PolicyBundleWire;
use crate::sync::trust::parse::principal_policy_wire::{
    check_signer_fingerprints, checkpoint_pin_to_json, resumed_entry_matches_expected_head,
};
use crate::sync::trust::principal_sync::{
    PrincipalPolicySignerKey, VerifiedPrincipalPolicyHead, verify_principal_policy_bundle_json,
};
use crate::sync::{SyncError, verify_obligations};

/// Verifies a principal policy bundle incrementally when `resumed` holds a
/// cryptographically Merkle-verified prefix of `resp`, verifying only the delta
/// ML-DSA-87 signatures (`K+1..=N`) plus current payload/envelope bindings.
/// Falls back to full [`verify_principal_policy_bundle_json`] whenever any
/// precondition is not met.
pub(in crate::sync) fn verify_principal_policy_bundle_with_resume(
    resp: PolicyBundleWire<'_>,
    signers: &[PrincipalPolicySignerKey],
    admins: Option<&OrganizationAdmins>,
    expected_reference: Option<&PrincipalHeadRef>,
    existing_cp: &PrincipalPolicyCheckpoint,
    resumed: Option<&ResumedVerifiedHistory>,
) -> Result<VerifiedPrincipalPolicyHead, SyncError> {
    if let Some(res) = resumed
        && let Some(outcome) = try_verify_bundle_incrementally(
            resp,
            signers,
            admins,
            expected_reference,
            existing_cp,
            res,
        )
    {
        return outcome;
    }
    verify_principal_policy_bundle_json(resp, signers, admins, expected_reference, existing_cp)
}

fn check_incremental_head_preconditions(
    head: &PrincipalHeadRef,
    entry_count: usize,
    expected_reference: Option<&PrincipalHeadRef>,
    existing_cp: &PrincipalPolicyCheckpoint,
    res: &ResumedVerifiedHistory,
) -> Option<()> {
    if head.principal_type != res.head.principal_type
        || head.principal_id != res.head.principal_id
        || u64::try_from(entry_count).ok() != Some(head.version)
    {
        return None;
    }
    if let Some(exp) = expected_reference {
        if exp.principal_type != head.principal_type
            || exp.principal_id != head.principal_id
            || exp.version == 0
            || exp.version > head.version
        {
            return None;
        }
        if exp.version <= res.head.version {
            let idx = usize::try_from(exp.version - 1).ok()?;
            let entry = &res.leaf_entries.get(idx)?.1;
            if !resumed_entry_matches_expected_head(entry, exp) {
                return None;
            }
        }
    }
    if let PrincipalPolicyPin::Pinned {
        version: cp_ver,
        state_hash: cp_hash,
        ..
    } = &existing_cp.pin
    {
        let cp_v = u64::try_from(*cp_ver).ok()?;
        if head.version < cp_v || (head.version == cp_v && head.state_hash != *cp_hash) {
            return None;
        }
    }
    Some(())
}

fn try_verify_bundle_incrementally(
    resp: PolicyBundleWire<'_>,
    signers: &[PrincipalPolicySignerKey],
    admins: Option<&OrganizationAdmins>,
    expected_reference: Option<&PrincipalHeadRef>,
    existing_cp: &PrincipalPolicyCheckpoint,
    res: &ResumedVerifiedHistory,
) -> Option<Result<VerifiedPrincipalPolicyHead, SyncError>> {
    if let Err(err) = check_signer_fingerprints(signers) {
        return Some(Err(err));
    }
    let parts = resp.extract_incremental_parts()?;
    let k = res.leaf_entries.len();
    if k == 0
        || parts.entries.len() < k
        || !res.wire_prefix_matches(WireHistoryEntriesRef::from_wire(&parts.entries), k)
    {
        return None;
    }
    let ext_auth = admins.map(OrganizationAdmins::history);
    if !checkpoint_allows_resume(&existing_cp.pin, &res.head)
        || !citations_allowed_by_authority(&res.leaf_entries, ext_auth)
    {
        return None;
    }
    check_incremental_head_preconditions(
        &parts.head,
        parts.entries.len(),
        expected_reference,
        existing_cp,
        res,
    )?;
    if parts.entries.len() > k {
        let checkpoint = checkpoint_pin_to_json(&existing_cp.pin);
        let verified = verify_bundle_delta(HistoryRun {
            principal_type: &res.head.principal_type,
            principal_id: &res.head.principal_id,
            previous: res.leaf_entries.last().map(|(_, entry)| entry),
            latest_authority: res.latest_authority.as_ref(),
            entries: parts.entries.get(k..)?,
            signers,
            external_authority: ext_auth,
            references: expected_reference.map_or(&[], std::slice::from_ref),
            checkpoint: checkpoint.as_ref(),
            index: None,
            more: false,
        });
        if let Err(err) = verified {
            return Some(Err(err));
        }
    }
    if let Err(err) = verify_and_build_current_bundle(CurrentBundlePartsWire {
        state: parts.cur_state,
        projection: parts.cur_proj,
        grants: parts.cur_grants,
        payload: Some(parts.cur_payload),
        member_envelopes: Some(&parts.normalized_envs),
    }) {
        return Some(Err(err));
    }
    Some(Ok(VerifiedPrincipalPolicyHead {
        principal_type: parts.head.principal_type,
        principal_id: parts.head.principal_id,
        version: parts.head.version,
        key_epoch: parts.head.key_epoch,
        key_fingerprint: parts.head.key_fingerprint,
        state_hash: parts.head.state_hash,
    }))
}

/// Settles the signatures before it reports any other refusal, as
/// [`verify_principal_policy_bundle_json`] does.
fn verify_bundle_delta(delta: HistoryRun<'_>) -> Result<(), SyncError> {
    let (obligations, accepted) = verify_history_run(delta)?;
    verify_obligations(&obligations)?;
    let _accepted = accepted?;
    Ok(())
}

#[cfg(test)]
#[path = "principal_sync_resume_tests.rs"]
mod tests;
