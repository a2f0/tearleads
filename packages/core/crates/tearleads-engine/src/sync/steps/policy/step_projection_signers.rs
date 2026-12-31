//! Reads whoever signed the folders and documents that the server sent.

use serde_json::Value;
use tearleads_client::ports::StoragePort;
use tearleads_client::repos::tombstone_holds::ContainerDocumentTombstoneHold;
use tearleads_core::canonical::StringSet;

use crate::sync::SyncError;
use crate::sync::placements::held_placements::note_known_holds;
use crate::sync::projections::deletion::DeletedFolder;
use crate::sync::runner::executor::{DefaultSyncLaneExecutor, projection_org_id};
use crate::sync::runner::executor_peer_collect::collect_missing_projection_signer_users;
use crate::sync::runner::executor_peer_warmup::{
    PeerChainWarmupStep, warm_pinned_root_signers_from_storage,
};
use crate::sync::runner::executor_principals::{
    StagedGroupPolicyWarmup, apply_warmed_group_policies, persist_warmed_group_policies,
};
use crate::sync::runner::executor_trust::{
    cache_verified_container_projection, cache_verified_document_projection,
};
use crate::sync::steps::policy::parse::step_projection_parse::MutableProjectionWire;
use crate::sync::steps::policy::step_projection::ProjectionTarget;
use crate::sync::steps::policy::step_projection_checkpoints::{
    KeyingIncidentSubject, record_keying_security_incident,
};
use crate::sync::steps::policy::step_projection_codec::{VerifiedServedBatch, is_served_document};
use crate::sync::steps::step_http::{StepPorts, StepRuntimeDeps};
use crate::sync::transport::remote_reset::run_sync_savepoint;
use crate::sync::trust::held_people::{HeldPeople, StoredPeople};
use crate::sync::trust::parse::trust_projection_parse::VerifiedSignedProjectionRef;
use crate::sync::trust::served_organization::ServedProjectionRef;
use crate::sync::trust::vouched_users::{VouchedUsers, accept_served};

/// Reads the signers of `projection` and `extras` whose keys the executor lacks. Those
/// whom this device does not know yet are held back.
pub(in crate::sync) fn read_missing_signers<P: StepPorts>(
    deps: &mut StepRuntimeDeps<'_, P>,
    projection: ServedProjectionRef<'_>,
    extras: &[(String, Value)],
    warmed_users: &StringSet,
) -> Result<PeerChainWarmupStep, SyncError> {
    let mut scoped_missing = Vec::new();
    for served in std::iter::once(projection).chain(
        extras
            .iter()
            .map(|(_, extra)| ServedProjectionRef::from_wire(extra)),
    ) {
        let org = projection_org_id(served);
        let mut missing =
            collect_missing_projection_signer_users(served, &deps.exec.signers_for_org(org));
        if !missing.is_empty() {
            warm_pinned_root_signers_from_storage(deps, org, &missing)?;
            missing =
                collect_missing_projection_signer_users(served, &deps.exec.signers_for_org(org));
        }
        let org_owned = org.map(str::to_owned);
        scoped_missing.extend(missing.into_iter().map(|uid| (org_owned.clone(), uid)));
    }
    Ok(PeerChainWarmupStep::of_scoped(scoped_missing, warmed_users).holding())
}

/// Accepts the verified `projection` and those of `verified.extras` that hold up,
/// then atomically commits only the staged policies relied on by accepted
/// signatures and vouched newcomers in one savepoint so a refused or unreferenced
/// projection leaves behind no checkpoints, ownership pins, or identity pins.
pub(in crate::sync) fn accept_and_commit_projection<P: StepPorts>(
    deps: &mut StepRuntimeDeps<'_, P>,
    target: &ProjectionTarget,
    projection: ServedProjectionRef<'_>,
    verified: VerifiedServedBatch,
    mut staged: StagedGroupPolicyWarmup,
    held: HeldPeople,
) -> Result<Vec<(String, Value)>, SyncError> {
    let mut merged_groups = deps.exec.group_policies().clone();
    merged_groups.extend(staged.policies.clone());
    let primary_founder_orgs = staged.founders.relied_on(deps.storage, projection)?;
    let mut extra_founder_orgs: tearleads_core::canonical::StringMap<Vec<String>> =
        tearleads_core::canonical::StringMap::new();
    for (id, extra, _) in &verified.extras {
        if let Some(orgs) = extra_founder_orgs.get_or_insert_default(id) {
            orgs.extend(
                staged
                    .founders
                    .relied_on(deps.storage, ServedProjectionRef::from_wire(extra))?,
            );
        }
    }
    let caller_user_id = deps.exec.author().signer_user_id.clone();
    let env = &deps.env;
    let (accepted, stored_policy, stored, signed_access) =
        run_sync_savepoint(deps.storage, "accept_signed", |tx| {
            let primary = VerifiedSignedProjectionRef::from_verified_served(
                projection.as_value(),
                &verified.primary,
            );
            let mut outcome = accept_served(
                tx,
                env,
                &caller_user_id,
                (target, primary),
                verified,
                &held,
                &merged_groups,
            )?;
            if !staged.is_empty() {
                let mut founder_orgs = primary_founder_orgs;
                for (id, _) in &outcome.extras {
                    if let Some(orgs) = extra_founder_orgs.get(id) {
                        founder_orgs.extend(orgs.iter().cloned());
                    }
                }
                retain_staged_for_group_refs(&outcome.group_refs, &founder_orgs, &mut staged);
            }
            let policy_vouched =
                VouchedUsers::signers_of_retained_policies(&staged, &outcome.disproved)?;
            outcome.vouched.extend(&policy_vouched);
            let stored_policy =
                persist_warmed_group_policies(tx, &mut staged, &policy_vouched, env.now_iso)?;
            Ok((
                outcome.extras,
                stored_policy,
                held.store_in(tx, &outcome.vouched)?,
                outcome.signed_access,
            ))
        })?;
    apply_accepted_trust(deps.exec, staged, &stored_policy, &stored)?;
    deps.exec.record_signed_access_side_effects(signed_access);
    Ok(accepted)
}

/// Keeps what was accepted for `target`, so that nobody asks for it again soon, and notes
/// which of the `known` holds it answers. A folder that is gone is asked for only when one
/// of its groups changes.
pub(in crate::sync) fn cache_accepted_projections<P: StepPorts>(
    deps: &mut StepRuntimeDeps<'_, P>,
    target: &ProjectionTarget,
    mut projection: MutableProjectionWire<'_>,
    extras: Vec<(String, Value)>,
    known: &[ContainerDocumentTombstoneHold],
) {
    let projection = projection.as_mut();
    note_known_holds(projection, known);
    let (held, exec) = (&mut *deps.held_citations, &mut *deps.exec);
    match target {
        ProjectionTarget::DeletedContainer(_) => {}
        ProjectionTarget::Container(_) | ProjectionTarget::ContainerBatch { .. } => {
            cache_verified_container_projection(
                held,
                crate::sync::executor::VerifiedContainerProjectionRef::from_verified(projection),
            );
        }
        ProjectionTarget::Document(_)
        | ProjectionTarget::DocumentBatch { .. }
        | ProjectionTarget::ContainerMetadata { .. } => {
            cache_verified_document_projection(
                held,
                crate::sync::executor::VerifiedDocumentHeadRef::from_verified(projection),
            );
        }
    }
    for (id, mut extra) in extras {
        note_known_holds(&mut extra, known);
        if is_served_document(target, true, ServedProjectionRef::from_wire(&extra)) {
            cache_verified_document_projection(
                held,
                crate::sync::executor::VerifiedDocumentHeadRef::from_verified(&extra),
            );
            exec.insert_prefetched_doc_projection(id, extra);
        } else {
            cache_verified_container_projection(
                held,
                crate::sync::executor::VerifiedContainerProjectionRef::from_verified(&extra),
            );
            exec.prime_verified_container_projection(id, extra);
        }
    }
}

/// Applies accepted group policies and registers newly stored signers after
/// the `"accept_signed"` savepoint commits.
pub(in crate::sync) fn apply_accepted_trust(
    exec: &mut DefaultSyncLaneExecutor,
    staged: StagedGroupPolicyWarmup,
    stored_policy: &StoredPeople,
    stored: &StoredPeople,
) -> Result<(), SyncError> {
    let (_, _, _, groups, caller_keys) = exec.split_trust_mut();
    apply_warmed_group_policies(staged, groups, caller_keys);
    stored_policy.register(exec)?;
    stored.register(exec)?;
    exec.note_trust_commit();
    Ok(())
}

/// Retains only staged policies and checkpoints actually referenced by accepted
/// verified signatures (or needed for an accepted new root's founder proof).
pub(in crate::sync) fn retain_staged_for_group_refs(
    group_refs: &[(String, String)],
    founder_orgs: &[String],
    staged: &mut StagedGroupPolicyWarmup,
) {
    // An organization's policy counts only if a group or the root of an accepted
    // projection needed it. Otherwise the server could serve a made-up one for the rest.
    let mut organizations =
        tearleads_core::canonical::StringSet::from_iter(founder_orgs.iter().cloned());
    let mut allowed = StringSet::new();
    for (org_id, pid) in group_refs {
        if staged.authority_parents.contains_key(pid) {
            let _ = organizations.insert(org_id.clone());
        }
        let _ = allowed.insert(pid.clone());
    }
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
    let mut kept_keys = tearleads_core::canonical::StringMap::new();
    for (epoch_id, secret) in std::mem::take(&mut staged.group_secret_keys_by_epoch_id) {
        let kept = epoch_id
            .strip_prefix("group:")
            .and_then(|rest| rest.rsplit_once(':'))
            .and_then(|(rest, _)| rest.rsplit_once(':'))
            .is_some_and(|(pid, _)| allowed.contains(pid));
        if kept {
            let _ = kept_keys.insert(epoch_id, secret);
        }
    }
    staged.group_secret_keys_by_epoch_id = kept_keys;
    staged.policy_signer_refs.retain(|key, _| {
        let Some((ptype, pid)) = key.split_once(':') else {
            return false;
        };
        let kept = if ptype == "organization" {
            &organizations
        } else {
            &allowed
        };
        kept.contains(pid)
    });
    let kept_signers = tearleads_core::canonical::StringSet::from_iter(
        staged
            .policy_signer_refs
            .values()
            .flat_map(|ids| ids.iter().cloned()),
    );
    staged.policy_signers.retain_scoped_users(&kept_signers);
}

/// Records `err`, refused while verifying `target`, as a security incident.
pub(in crate::sync) fn record_projection_incident<S: StoragePort + ?Sized>(
    storage: &mut S,
    target: &ProjectionTarget,
    api_origin: &str,
    err: &SyncError,
    now_iso: &str,
) {
    let (operation, object_kind, object_id) = match target {
        ProjectionTarget::Container(id)
        | ProjectionTarget::ContainerBatch { primary_id: id, .. }
        | ProjectionTarget::ContainerMetadata {
            container_id: id, ..
        } => ("container.destination.verify", "container", id),
        ProjectionTarget::DeletedContainer(DeletedFolder { id, .. }) => {
            ("container.deletion.verify", "container", id)
        }
        ProjectionTarget::Document(id) | ProjectionTarget::DocumentBatch { primary_id: id, .. } => {
            ("document.sync", "document", id)
        }
    };
    record_keying_security_incident(
        storage,
        &KeyingIncidentSubject {
            trust_domain: Some(api_origin),
            operation,
            object_kind,
            object_id: Some(object_id),
            organization_id: None,
        },
        err,
        now_iso,
    );
}
