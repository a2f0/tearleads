//! Reads whoever signed the folders and documents that the server sent.

use std::collections::BTreeSet;

use serde_json::Value;

use super::executor_peer_collect::{
    collect_missing_projection_device_chain_users, collect_missing_projection_signer_users,
};
use super::executor_peer_warmup::{PeerChainWarmupStep, warm_pinned_root_signers_from_storage};
use super::held_people::HeldPeople;
use super::remote_reset::run_sync_savepoint;
use super::step_http::{StepPorts, StepRuntimeDeps};
use super::step_projection::ProjectionTarget;
use super::step_projection_checkpoints::{
    accept_extra_projections, enforce_and_advance_projection_checkpoints,
};
use super::vouched_users::{VouchedUsers, accept_served};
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

/// Accepts the verified `projection` and those of `extras` that this device has not seen in a
/// newer state. Stores the people of `held` whose signatures these have, in the same
/// transaction: nobody stays behind for a refused projection, and none is accepted from
/// somebody else than the person whom this device has stored meanwhile.
pub(super) fn accept_and_store_signers<P: StepPorts>(
    deps: &mut StepRuntimeDeps<'_, P>,
    target: &ProjectionTarget,
    projection: &Value,
    extras: Vec<(String, Value)>,
    held: HeldPeople,
) -> Result<Vec<(String, Value)>, SyncError> {
    let now_iso = deps.env.now_iso;
    if held.is_empty() {
        enforce_and_advance_projection_checkpoints(deps.storage, target, projection, now_iso)?;
        return accept_extra_projections(deps.storage, extras, now_iso);
    }
    let (_, known, _, groups, _) = deps.exec.split_trust_mut();
    let signers = held.signers(known);
    let (accepted, stored) = run_sync_savepoint(deps.storage, "accept_signed", |tx| {
        let (accepted, signatures) =
            accept_served(tx, target, projection, extras, &signers, groups, now_iso)?;
        let vouched = VouchedUsers::compared(&signatures, &held, groups)?;
        Ok((accepted, held.store_in(tx, &vouched)?))
    })?;
    deps.exec.note_trust_commit();
    stored.register(deps.exec)?;
    Ok(accepted)
}
