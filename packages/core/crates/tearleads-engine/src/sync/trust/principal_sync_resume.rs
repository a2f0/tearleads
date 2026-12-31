//! Incremental bundle verification over a Merkle-verified local prefix for
//! [`crate::sync::steps::policy::step_policy_warmup::GroupPolicyWarmupStep`].

use tearleads_client::repos::checkpoints::{PrincipalPolicyCheckpoint, PrincipalPolicyPin};
use tearleads_core::hash::sha256_bytes;
use tearleads_core::keying::principal::history::{
    HistoryPageFailure, HistoryPageInput, verify_history_page,
};
use tearleads_core::keying::principal::policy::PolicyChainPrincipal;
use tearleads_core::keying::{
    JsValue, KeyingRefusal, KeyingVerificationCode, Obligations, read_artifacts,
};

use crate::admin::policy_history::VerifiedPolicyAuthority;
use crate::admin::policy_history::parse::{CurrentBundlePartsWire, WireHistoryEntriesRef};
use crate::admin::policy_history_bundle::verify_and_build_current_bundle;
use crate::admin::policy_history_resume::{
    ResumedVerifiedHistory, checkpoint_allows_resume, citations_allowed_by_authority,
};
use crate::admin::policy_types::PrincipalHeadRef;
use crate::sync::trust::organization_admins::OrganizationAdmins;
use crate::sync::trust::parse::principal_policy_parse::PolicyBundleWire;
use crate::sync::trust::parse::principal_policy_wire::{
    PolicyDeltaEntriesWire, checkpoint_pin_to_json, expected_reference_to_json, opt_artifact_json,
    resumed_entry_matches_expected_head, signers_to_json,
};
use crate::sync::trust::principal_sync::{
    ExpectedPrincipalHead, PrincipalPolicySignerKey, VerifiedPrincipalPolicyHead,
    verify_principal_policy_bundle_json,
};
use crate::sync::{SyncError, artifact_from_json, hex_lower, verify_obligations};

/// Verifies a principal policy bundle incrementally when `resumed` holds a
/// cryptographically Merkle-verified prefix of `resp`, verifying only the delta
/// ML-DSA-87 signatures (`K+1..=N`) plus current payload/envelope bindings.
/// Falls back to full [`verify_principal_policy_bundle_json`] whenever any
/// precondition is not met.
pub(in crate::sync) fn verify_principal_policy_bundle_with_resume(
    resp: PolicyBundleWire<'_>,
    signers: &[PrincipalPolicySignerKey],
    admins: Option<&OrganizationAdmins>,
    expected_reference: Option<&ExpectedPrincipalHead>,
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
    expected_reference: Option<&ExpectedPrincipalHead>,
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
    expected_reference: Option<&ExpectedPrincipalHead>,
    existing_cp: &PrincipalPolicyCheckpoint,
    res: &ResumedVerifiedHistory,
) -> Option<Result<VerifiedPrincipalPolicyHead, SyncError>> {
    for signer in signers {
        if hex_lower(&sha256_bytes(&signer.signing_public_key)) != signer.signing_key_fingerprint {
            return Some(Err(SyncError::Crypto(format!(
                "principal policy signer {} fingerprint does not match signing_public_key",
                signer.user_id
            ))));
        }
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
        let delta = PolicyDeltaEntriesWire::from_wire(parts.entries.get(k..)?);
        let ctx = DeltaVerifyContext {
            res,
            signers,
            external_authority: ext_auth,
            expected_reference,
            existing_cp,
        };
        if let Err(err) = verify_delta_entries_for_bundle(&ctx, delta) {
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

struct DeltaVerifyContext<'a> {
    res: &'a ResumedVerifiedHistory,
    signers: &'a [PrincipalPolicySignerKey],
    external_authority: Option<&'a VerifiedPolicyAuthority>,
    expected_reference: Option<&'a ExpectedPrincipalHead>,
    existing_cp: &'a PrincipalPolicyCheckpoint,
}

fn verify_delta_entries_for_bundle(
    ctx: &DeltaVerifyContext<'_>,
    delta_entries: PolicyDeltaEntriesWire<'_>,
) -> Result<(), SyncError> {
    let previous_entry = &ctx
        .res
        .leaf_entries
        .last()
        .ok_or_else(|| SyncError::protocol("resumed policy history has no leaves"))?
        .1;
    let latest_auth_json = ctx
        .res
        .latest_authority
        .as_ref()
        .map(PrincipalHeadRef::to_json);
    let prev_art = artifact_from_json(previous_entry)?;
    let auth_art = opt_artifact_json(latest_auth_json.as_ref())?;
    let entries_art = delta_entries.to_artifact()?;
    let signers_art = artifact_from_json(&signers_to_json(ctx.signers))?;
    let ext_art = opt_artifact_json(
        ctx.external_authority
            .map(VerifiedPolicyAuthority::as_value),
    )?;
    let refs_val = ctx.expected_reference.map(expected_reference_to_json);
    let refs_art = opt_artifact_json(refs_val.as_ref())?;
    let cp_json = checkpoint_pin_to_json(&ctx.existing_cp.pin);
    let cp_art = opt_artifact_json(cp_json.as_ref())?;
    let pks: Vec<Vec<u8>> = ctx
        .signers
        .iter()
        .map(|s| s.signing_public_key.clone())
        .collect();
    let mut obligations = Obligations::new();
    let page_result = read_artifacts(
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
                    principal_type: Some(&ctx.res.head.principal_type),
                    principal_id: Some(&ctx.res.head.principal_id),
                },
                previous: Some(prev_js),
                latest_authority: latest_auth_json.is_some().then_some(auth_js),
                entries: Some(&entry_vec),
                signers: signers_js,
                signer_public_keys: &pks,
                detached_signer_keys: None,
                external_authority: ext_js,
                references: refs_js,
                checkpoint: cp_json.is_some().then_some(cp_js),
                index: None,
                more: false,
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
    // Settle ML-DSA-87 signature obligations BEFORE returning inner checkpoint/
    // structural refusals, matching `verify_principal_policy_bundle_json`.
    verify_obligations(&obligations)?;
    let _accepted = page_result?;
    Ok(())
}
