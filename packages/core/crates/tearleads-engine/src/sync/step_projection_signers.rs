//! Reads whoever signed the folders and documents that the server sent.

use std::collections::{BTreeMap, BTreeSet};

use serde_json::Value;

use super::executor_peer_collect::{
    collect_missing_projection_device_chain_users, collect_missing_projection_signer_users,
};
use super::executor_peer_warmup::{PeerChainWarmupStep, warm_pinned_root_signers_from_storage};
use super::executor_principal_signers::collect_projection_group_refs;
use super::executor_principals::{
    StagedGroupPolicyWarmup, apply_warmed_group_policies, persist_warmed_group_policies,
};
use super::held_people::HeldPeople;
use super::remote_reset::run_sync_savepoint;
use super::step_http::{StepPorts, StepRuntimeDeps};
use super::step_projection::ProjectionTarget;
use super::step_projection_codec::VerifiedServedBatch;
use super::vouched_users::accept_served;
use super::{SyncError, WriterKeyMap};

/// Reads the signers of `projection` and `extras` whose keys the executor lacks. Those
/// whom this device does not know yet are held back.
pub(super) fn read_missing_signers<P: StepPorts>(
    deps: &mut StepRuntimeDeps<'_, P>,
    projection: &Value,
    extras: &[(String, Value)],
    warmed_users: &BTreeSet<String>,
) -> Result<PeerChainWarmupStep, SyncError> {
    let served = || std::iter::once(projection).chain(extras.iter().map(|(_, extra)| extra));
    let missing_among = |signers: &WriterKeyMap| {
        let missing = served().map(|one| collect_missing_projection_signer_users(one, signers));
        Vec::from_iter(missing.flatten())
    };
    let mut missing = missing_among(deps.exec.signer_public_keys());
    if !missing.is_empty() {
        warm_pinned_root_signers_from_storage(deps, &missing)?;
        missing = missing_among(deps.exec.signer_public_keys());
    }
    let signers = deps.exec.signer_public_keys();
    let device_users = tearleads_core::canonical::collect_btree_set(
        served().flat_map(|one| collect_missing_projection_device_chain_users(one, signers)),
    );
    Ok(PeerChainWarmupStep::of_all(missing, warmed_users)
        .holding()
        .with_device_chain_filter(device_users))
}

/// Accepts the verified `projection` and those of `verified.extras` that hold up,
/// then atomically commits staged group policies and vouched newcomers in one
/// savepoint so a refused projection or extra leaves behind no checkpoints,
/// ownership pins, or identity pins.
pub(super) fn accept_and_commit_projection<P: StepPorts>(
    deps: &mut StepRuntimeDeps<'_, P>,
    target: &ProjectionTarget,
    projection: &Value,
    verified: VerifiedServedBatch,
    mut staged: StagedGroupPolicyWarmup,
    held: HeldPeople,
) -> Result<Vec<(String, Value)>, SyncError> {
    let mut merged_groups = deps.exec.group_policies().clone();
    merged_groups.extend(staged.policies.clone());
    let primary_founder_orgs = staged.founders.relied_on(deps.storage, projection)?;
    let mut extra_founder_orgs = BTreeMap::new();
    for (id, extra, _) in &verified.extras {
        let _ =
            extra_founder_orgs.insert(id.clone(), staged.founders.relied_on(deps.storage, extra)?);
    }
    let env = &deps.env;
    let (accepted, stored) = run_sync_savepoint(deps.storage, "accept_signed", |tx| {
        let outcome = accept_served(tx, env, target, projection, verified, &held, &merged_groups)?;
        if outcome.any_extra_rejected {
            let mut founder_orgs = primary_founder_orgs;
            for (id, _) in &outcome.extras {
                if let Some(orgs) = extra_founder_orgs.get(id) {
                    founder_orgs.extend(orgs.iter().cloned());
                }
            }
            let kept: Vec<&Value> = outcome.extras.iter().map(|(_, p)| p).collect();
            retain_staged_for_accepted(projection, &kept, &founder_orgs, &mut staged);
        }
        persist_warmed_group_policies(tx, &staged, env.now_iso)?;
        Ok((outcome.extras, held.store_in(tx, &outcome.vouched)?))
    })?;
    let (_, _, _, groups, caller_keys) = deps.exec.split_trust_mut();
    apply_warmed_group_policies(staged, groups, caller_keys);
    stored.register(deps.exec)?;
    deps.exec.note_trust_commit();
    Ok(accepted)
}

pub(super) fn retain_staged_for_accepted(
    projection: &Value,
    accepted_extras: &[&Value],
    founder_orgs: &[String],
    staged: &mut StagedGroupPolicyWarmup,
) {
    let mut refs = Vec::new();
    collect_projection_group_refs(projection, &mut refs);
    for eproj in accepted_extras {
        collect_projection_group_refs(eproj, &mut refs);
    }
    // An organization's policy counts only if a group or the root of an accepted
    // projection needed it. Otherwise the server could serve a made-up one for the rest.
    let mut organizations = tearleads_core::canonical::collect_btree_set(
        refs.iter()
            .filter(|r| staged.authority_parents.contains_key(&r.head.principal_id))
            .map(|r| r.organization_id.clone()),
    );
    organizations.extend(founder_orgs.iter().cloned());
    // An accepted projection names only groups of its own organization, so the
    // ID is enough here.
    let mut allowed =
        tearleads_core::canonical::collect_btree_set(refs.into_iter().map(|r| r.head.principal_id));
    let parents: Vec<String> = allowed
        .iter()
        .filter_map(|pid| staged.authority_parents.get(pid).cloned())
        .collect();
    allowed.extend(parents);
    staged.checkpoints.retain(|cp| {
        let kept = if cp.principal_type == "organization" {
            &organizations
        } else {
            &allowed
        };
        kept.contains(&cp.principal_id)
    });
    let mut kept_policies = tearleads_core::canonical::StringMap::new();
    for (pid, pol) in std::mem::take(&mut staged.policies) {
        if allowed.contains(&pid) {
            let _ = kept_policies.insert(pid, pol);
        }
    }
    staged.policies = kept_policies;
}
