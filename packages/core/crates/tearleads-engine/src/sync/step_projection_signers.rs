//! Reads whoever signed the folders and documents that the server sent.

use std::collections::BTreeSet;

use serde_json::Value;
use tearleads_core::canonical::StringMap;

use super::executor_peer_collect::{
    collect_missing_projection_device_chain_users, collect_missing_projection_signer_users,
};
use super::executor_peer_warmup::{PeerChainWarmupStep, warm_pinned_root_signers_from_storage};
use super::executor_principals::StagedGroupPolicyWarmup;
use super::held_people::HeldPeople;
use super::step_http::{StepPorts, StepRuntimeDeps};
use super::step_projection::ProjectionTarget;
use super::step_projection_codec::{verify_and_filter_staged_batch, verify_served};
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
    let device_users = served()
        .flat_map(|one| collect_missing_projection_device_chain_users(one, signers))
        .collect();
    Ok(PeerChainWarmupStep::of_all(missing, warmed_users)
        .holding()
        .with_device_chain_filter(device_users))
}

/// Verifies what the server sent for `target` with the keys of `held` as well. Returns the
/// extras that are valid, after storing the people whose keys that took.
pub(super) fn verify_and_store_signers<P: StepPorts>(
    deps: &mut StepRuntimeDeps<'_, P>,
    target: &ProjectionTarget,
    projection: &Value,
    extras: Vec<(String, Value)>,
    staged: &mut StagedGroupPolicyWarmup,
    mut held: HeldPeople,
) -> Result<Vec<(String, Value)>, SyncError> {
    let (_, known, _, groups, _) = deps.exec.split_trust_mut();
    let mut policies = StringMap::new();
    if !held.is_empty() {
        policies.clone_from(groups);
        policies.extend(staged.policies.clone());
    }
    let verified_extras = verify_and_filter_staged_batch(
        deps.storage,
        target,
        projection,
        extras,
        staged,
        &held.signers(known),
        groups,
    )?;
    held.keep_needed(known, |signers| {
        verify_served(target, false, projection, signers, &policies)?;
        let mut extras = verified_extras.iter();
        extras.try_for_each(|(_, extra)| verify_served(target, true, extra, signers, &policies))
    });
    held.store(deps)?;
    Ok(verified_extras)
}
