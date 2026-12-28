//! Container KEK rematerialization, journaled compound policy submission, and
//! ack persistence for [`super::personal_org_rotation`].

use std::collections::BTreeMap;

use serde_json::Value;
use tearleads_client::ports::{BulkCryptoPort, ClockPort, HttpPort, RngPort, StoragePort};
use tearleads_core::canonical::{StringMap, StringSet};
use tearleads_core::hash::sha256_bytes;
use zeroize::Zeroizing;

use super::granted_folders::report_returned_folders;
use super::http::AdminHttpClient;
use super::personal_org_rotation::{PersonalOrgRotationActor, PersonalOrgRotationEffects};
use super::personal_org_rotation_acks::persist_committed_acks;
use super::personal_org_rotation_rekey::{
    fetch_verified_projections, plan_rekeys_for_ids, renew_returned_ancestors,
};
use super::personal_org_rotation_trust::{
    ResolvedRotationTrust, build_ext_auth_json, load_group_summary,
};
use super::policy_history::VerifiedPrincipalHistorySummary;
use super::policy_journal::{
    AuthoredPrincipalMutation, DeviceSignerScope, JournalReadResult, JournalRecoveryOutcome,
    JournalSigningKeypair, JournalSubmitOutcome, PrincipalMutationJournalScope,
    read_journaled_principal_mutation, recover_journaled_principal_mutation,
    submit_journaled_principal_mutation,
};
use super::policy_mutations::{
    MemberEncryptionTarget, OrganizationAuthorityDescriptor, PrincipalGrantEntry, PrincipalHeadRef,
    PrincipalProjectionEntry,
};
use super::policy_snapshot::{
    NextGroupPolicy, build_group_policy_ref, file_group_keys, parse_snapshot_from_summary,
};
use crate::sync::crypto_kek_wrap::derive_principal_recipient_key_epoch_id;
use crate::sync::mutations::{
    CallerUnwrapKeys, ContainerMutationAuthor, ContainerMutationContext, ContainerMutationPlanHead,
    GroupPrincipalPolicyRef, MAX_ROTATION_CONTAINER_REKEYS, parse_descendant_rekeys_required,
};
use crate::sync::projections::deletion::{GroupsNow, ProvenDeletions};
use crate::sync::projections_wire::HeldProjectionCitations;
use crate::sync::recipient_checkpoints::extract_member_identities;
use crate::sync::{SyncError, hex_lower};

const MAX_CARRIED_REKEY_ROUNDS: usize = 4;

#[derive(Default)]
pub(super) struct RekeyPlanState {
    pub(super) projections_by_id: BTreeMap<String, Value>,
    pub(super) authored_paths: Vec<Value>,
    pub(super) temp_keks: StringMap<Zeroizing<[u8; 32]>>,
    pub(super) heads: Vec<ContainerMutationPlanHead>,
    pub(super) requests: Vec<Value>,
}

/// The directory of the organization once one of its groups is at `head`.
pub(super) fn with_new_head(
    descriptor: &OrganizationAuthorityDescriptor,
    head: &PrincipalHeadRef,
) -> OrganizationAuthorityDescriptor {
    let mut next = descriptor.clone();
    next.group_heads
        .retain(|other| other.principal_id != head.principal_id);
    next.group_heads.push(head.clone());
    next
}

pub(super) fn collect_member_targets(
    trust: &ResolvedRotationTrust,
    proj: &[PrincipalProjectionEntry],
) -> Result<Vec<MemberEncryptionTarget>, SyncError> {
    proj.iter()
        .map(|m| {
            trust
                .member_targets
                .get(&m.user_id)
                .cloned()
                .ok_or_else(|| {
                    SyncError::Protocol(format!("missing target for member {}", m.user_id))
                })
        })
        .collect()
}

#[allow(clippy::too_many_arguments)]
pub(super) fn load_org_group_maps<S, H, K>(
    storage: &mut S,
    client: &mut AdminHttpClient<'_, H, K>,
    trust: &ResolvedRotationTrust,
    organization_id: &str,
    descriptor: &OrganizationAuthorityDescriptor,
    admins_summary: &VerifiedPrincipalHistorySummary,
    target_summary: &VerifiedPrincipalHistorySummary,
    rotated_head: &PrincipalHeadRef,
    next_enc_pk: &str,
    new_group_sk: Option<Zeroizing<Vec<u8>>>,
    actor: &PersonalOrgRotationActor<'_>,
    now_iso: &str,
    now_epoch_ms: i64,
) -> Result<(CallerUnwrapKeys, StringMap<GroupPrincipalPolicyRef>), SyncError>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
{
    let mut all_groups = StringMap::new();
    let _ = all_groups.insert(
        target_summary.head.principal_id.clone(),
        target_summary.clone(),
    );
    let _ = all_groups.insert(
        admins_summary.head.principal_id.clone(),
        admins_summary.clone(),
    );
    let admins_ext = build_ext_auth_json(admins_summary);
    for head in &descriptor.group_heads {
        if !all_groups.contains_key(&head.principal_id)
            && !trust.unreadable_groups.contains(&head.principal_id)
        {
            let loaded = load_group_summary(
                storage,
                client,
                trust,
                organization_id,
                &head.principal_id,
                Some(&head.state_hash),
                Some(&admins_ext),
                now_iso,
                now_epoch_ms,
            )?;
            let _ = all_groups.insert(head.principal_id.clone(), loaded);
        }
    }
    let mut caller_keys = CallerUnwrapKeys {
        user_secret_keys_by_fingerprint: actor.user_secret_keys_by_fingerprint.clone(),
        group_secret_keys_by_epoch_id: StringMap::new(),
    };
    let mut group_policies = StringMap::new();
    for (pid, summary) in &all_groups {
        let snap = parse_snapshot_from_summary(summary)?;
        // A rotation changes no members, so the next policy keeps them.
        let next_override = (pid == &rotated_head.principal_id).then_some(NextGroupPolicy {
            head: rotated_head,
            encapsulation_public_key: next_enc_pk,
            member_user_ids: &summary.member_user_ids,
            member_identities: extract_member_identities(
                summary
                    .current_bundle
                    .as_ref()
                    .and_then(|it| it.get("currentProjection")),
            ),
        });
        let policy = build_group_policy_ref(summary, next_override);
        file_group_keys(&snap, &policy, &mut caller_keys);
        let _ = group_policies.insert(pid.clone(), policy);
    }
    if let Some(sk) = new_group_sk {
        let new_ep_id = derive_principal_recipient_key_epoch_id(
            "group",
            &rotated_head.principal_id,
            rotated_head.key_epoch,
            &rotated_head.state_hash,
        );
        let _ = caller_keys
            .group_secret_keys_by_epoch_id
            .insert(new_ep_id, sk);
    }
    Ok((caller_keys, group_policies))
}

pub(super) fn build_rotation_journal_scope(
    api_origin: &str,
    organization_id: &str,
    actor: &PersonalOrgRotationActor<'_>,
) -> PrincipalMutationJournalScope {
    let active_signer_fp = hex_lower(&sha256_bytes(actor.signer_signing_public_key));
    PrincipalMutationJournalScope {
        identity_trust_domain: api_origin.to_owned(),
        organization_id: organization_id.to_owned(),
        user_id: actor.user_id.to_owned(),
        signing_fingerprint: active_signer_fp.clone(),
        device_signer: actor.device_id.map(|did| DeviceSignerScope {
            device_id: did.to_owned(),
            fingerprint: active_signer_fp,
        }),
    }
}

/// Whether a rotation was sent whose outcome is unknown.
pub(super) fn is_rotation_pending<S: StoragePort + ?Sized>(
    storage: &mut S,
    api_origin: &str,
    organization_id: &str,
    actor: &PersonalOrgRotationActor<'_>,
) -> Result<bool, SyncError> {
    let scope = build_rotation_journal_scope(api_origin, organization_id, actor);
    let saved =
        read_journaled_principal_mutation(storage, &scope, actor.signer_signing_public_key)?;
    Ok(!matches!(saved, JournalReadResult::Empty))
}

/// Replays and clears any pending `principal_mutation_journal` entry for this
/// `(organization_id, actor)` scope left behind by an earlier `OutcomeUnknown`
/// (e.g. offline/503) rotation attempt before reading current group heads.
pub(super) fn recover_pending_rotation_journal<S, H, K>(
    storage: &mut S,
    client: &mut AdminHttpClient<'_, H, K>,
    actor: &PersonalOrgRotationActor<'_>,
    organization_id: &str,
    effects: &mut PersonalOrgRotationEffects,
) -> Result<Option<String>, SyncError>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
{
    let scope =
        build_rotation_journal_scope(client.as_sync_client().api_origin(), organization_id, actor);
    match recover_journaled_principal_mutation(
        storage,
        client,
        &scope,
        actor.signer_signing_public_key,
        None,
    )? {
        JournalRecoveryOutcome::NothingPending => Ok(None),
        JournalRecoveryOutcome::Recovered { mutation, response } => {
            if let AuthoredPrincipalMutation::Compound { group_id, request } = mutation {
                effects.committed_requests.push((request, response));
                return Ok(Some(group_id));
            }
            Ok(None)
        }
        JournalRecoveryOutcome::OutcomeUnknown { error } => Err(error),
    }
}

/// Who signs the changes of the folders.
fn author_of(
    actor: &PersonalOrgRotationActor<'_>,
    organization_id: &str,
) -> ContainerMutationAuthor {
    ContainerMutationAuthor {
        organization_id: organization_id.to_owned(),
        signer_user_id: actor.user_id.to_owned(),
        signer_device_id: actor.signer_device_id.to_owned(),
        signer_public_key: actor.signer_signing_public_key.to_vec(),
        signer_secret_key: Zeroizing::new(actor.signer_signing_secret_key.to_vec()),
    }
}

fn policies_with_target(
    base: &StringMap<GroupPrincipalPolicyRef>,
    target: &GroupPrincipalPolicyRef,
) -> StringMap<GroupPrincipalPolicyRef> {
    let mut map = base.clone();
    let _ = map.insert(target.principal_id.clone(), target.clone());
    map
}

/// Plans container KEK rekeys for all containers granted to the rotated group,
/// submits the journaled compound `{ groupPolicy, organizationPolicy }` commit
/// with carried-descendant retries, verifies & persists container acks, and
/// records updated KEKs / evicted IDs / committed bundles into `effects`.
///
/// Does not commit the group if it can give up grants of deleted folders, and returns these.
/// Its policy has to be signed again without them.
#[allow(clippy::too_many_arguments)]
pub(super) fn commit_rotated_group_with_rekeys<S, H, K, R, C>(
    storage: &mut S,
    client: &mut AdminHttpClient<'_, H, K>,
    crypto: &C,
    rng: &mut R,
    held: &mut HeldProjectionCitations,
    actor: &PersonalOrgRotationActor<'_>,
    organization_id: &str,
    group_id: &str,
    grants: &[PrincipalGrantEntry],
    group_policy_req: Value,
    org_policy_req: &Value,
    caller_keys: &CallerUnwrapKeys,
    group_policies: &StringMap<GroupPrincipalPolicyRef>,
    target_policy_before: &GroupPrincipalPolicyRef,
    members_id: &str,
    trust: &ResolvedRotationTrust,
    now_iso: &str,
    effects: &mut PersonalOrgRotationEffects,
) -> Result<StringSet, SyncError>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
    R: RngPort + ?Sized,
    C: BulkCryptoPort + ?Sized,
{
    let author = author_of(actor, organization_id);
    let sink = std::cell::RefCell::default();
    let ctx = ContainerMutationContext {
        author: &author,
        caller_keys,
        user_targets: &trust.user_targets,
        user_chain_histories: Some(&trust.user_chain_histories),
        group_policies,
        unread_groups: Some(&trust.unreadable_groups),
        signer_public_keys: &trust.writer_signers,
        signed_access_sink: Some(&sink),
        now_iso,
    };
    let res = (|| -> Result<StringSet, SyncError> {
        let ids: Vec<String> = grants.iter().map(|g| g.container_id.clone()).collect();
        let granted = StringSet::from_iter(ids.iter().cloned());
        let before_policies = policies_with_target(group_policies, target_policy_before);
        let before = GroupsNow {
            policies: &before_policies,
            members_id,
        };
        let mut proven = ProvenDeletions::default();
        let mut served = fetch_verified_projections(
            storage,
            client,
            crypto,
            rng,
            held,
            &ids,
            &granted,
            Some(before),
            &mut proven,
            &ctx,
        )?;
        let mut temp_keks = StringMap::new();
        renew_returned_ancestors(
            storage,
            client,
            crypto,
            rng,
            held,
            &ids,
            &granted,
            &mut proven,
            &ctx,
            before,
            &mut served,
            &mut temp_keks,
            &mut effects.evicted_container_ids,
        )?;
        if !proven.without_grant.is_empty() {
            return Ok(proven.without_grant);
        }
        report_returned_folders(
            storage,
            served.values(),
            group_policies,
            &[group_id],
            client.as_sync_client().api_origin(),
            now_iso,
        );
        let ids: Vec<String> = served.keys().cloned().collect();
        let mut plan_state = RekeyPlanState {
            projections_by_id: served,
            temp_keks,
            ..Default::default()
        };
        plan_rekeys_for_ids(storage, crypto, rng, &ctx, &ids, &mut plan_state)?;
        let response = submit_with_carried_rekeys(
            storage,
            client,
            crypto,
            rng,
            held,
            actor,
            organization_id,
            group_id,
            group_policy_req,
            org_policy_req,
            &ctx,
            &mut plan_state,
            effects,
        )?;
        persist_committed_acks(
            storage,
            client,
            rng,
            organization_id,
            &ctx,
            &plan_state.heads,
            &response,
            now_iso,
            effects,
        )?;
        effects.new_keks.extend(plan_state.temp_keks);
        Ok(StringSet::new())
    })();
    effects.signed_access.merge(sink.into_inner());
    res
}

#[allow(clippy::too_many_arguments)]
fn submit_with_carried_rekeys<S, H, K, R, C>(
    storage: &mut S,
    client: &mut AdminHttpClient<'_, H, K>,
    crypto: &C,
    rng: &mut R,
    held: &mut HeldProjectionCitations,
    actor: &PersonalOrgRotationActor<'_>,
    organization_id: &str,
    group_id: &str,
    mut group_policy_req: Value,
    org_policy_req: &Value,
    ctx: &ContainerMutationContext<'_>,
    plan_state: &mut RekeyPlanState,
    effects: &mut PersonalOrgRotationEffects,
) -> Result<Value, SyncError>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
    R: RngPort + ?Sized,
    C: BulkCryptoPort + ?Sized,
{
    let scope =
        build_rotation_journal_scope(client.as_sync_client().api_origin(), organization_id, actor);
    let mut round = 0_usize;
    loop {
        if let Some(gp_obj) = group_policy_req.as_object_mut() {
            let _ = gp_obj.insert(
                "containerMutations".to_owned(),
                Value::Array(plan_state.requests.clone()),
            );
        }
        let compound = crate::json_obj! {
            "groupPolicy": &group_policy_req,
            "organizationPolicy": org_policy_req,
        };
        let outcome = submit_journaled_principal_mutation(
            storage,
            client,
            rng,
            &scope,
            &AuthoredPrincipalMutation::Compound {
                group_id: group_id.to_owned(),
                request: compound.clone(),
            },
            JournalSigningKeypair {
                public_key: actor.signer_signing_public_key,
                secret_key: actor.signer_signing_secret_key,
            },
            None,
        )?;
        match outcome {
            JournalSubmitOutcome::Committed { response } => {
                effects
                    .committed_requests
                    .push((compound, response.clone()));
                return Ok(response);
            }
            JournalSubmitOutcome::InitialRefusal { error }
                if round < MAX_CARRIED_REKEY_ROUNDS
                    && let Ok(Some(required_ids)) = parse_descendant_rekeys_required(&error) =>
            {
                let missing: Vec<String> = required_ids
                    .into_iter()
                    .filter(|cid| !plan_state.heads.iter().any(|h| h.container_id == *cid))
                    .collect();
                if missing.is_empty()
                    || plan_state.heads.len().saturating_add(missing.len())
                        > MAX_ROTATION_CONTAINER_REKEYS
                {
                    return Err(error);
                }
                let none = StringSet::new();
                let fetched = fetch_verified_projections(
                    storage,
                    client,
                    crypto,
                    rng,
                    held,
                    &missing,
                    &none,
                    None,
                    &mut ProvenDeletions::default(),
                    ctx,
                )?;
                plan_state.projections_by_id.extend(fetched);
                plan_rekeys_for_ids(storage, crypto, rng, ctx, &missing, plan_state)?;
                round += 1;
            }
            JournalSubmitOutcome::InitialRefusal { error }
            | JournalSubmitOutcome::OutcomeUnknown { error } => return Err(error),
        }
    }
}
