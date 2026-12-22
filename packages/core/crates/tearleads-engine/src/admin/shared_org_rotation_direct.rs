//! New keys for the folders that are shared with a user by name.
//!
//! Such a folder's key is wrapped for the user's own key and not for a group's, so
//! no rotation of a group reaches it. Until it gets a new key, a device that the user
//! removed can open the folder and whatever is written there later.
//!
//! The server lists these folders, and nothing signs that list. It decides only what is
//! read: a folder that is missing from it keeps its key, and one that does not belong
//! there gets no other recipients than its own signed state names.

use serde_json::Value;
use tearleads_client::ports::{BulkCryptoPort, ClockPort, HttpPort, RngPort, StoragePort};
use tearleads_client::repos::org_read_model::{
    OrgContainerGrantSubject, load_org_container_grants,
};
use tearleads_core::canonical::{StringMap, StringSet};
use zeroize::Zeroizing;

use super::granted_folders::says_deleted;
use super::http::AdminHttpClient;
use super::member_key_look::{UnfinishedKeyLook, WrappedMember};
use super::personal_org_rotation::{PersonalOrgRotationActor, PersonalOrgRotationEffects};
use super::personal_org_rotation_trust::ResolvedRotationTrust;
use super::policy_snapshot::{
    build_group_policy_ref, file_group_keys, parse_snapshot_from_summary,
};
use super::shared_org_rotation::{RotationRun, has_outdated_member};
use super::shared_org_rotation_members::{Progress, admit_recipients};
use super::shared_org_rotation_policies::{LoadedOrganization, load_group};
use super::shared_org_rotation_refusals::{explain_refused_folder, is_temporary, refuse_folder};
use crate::sync::SyncError;
use crate::sync::mutations::{
    CallerUnwrapKeys, ContainerMutationAuthor, ContainerMutationContext, GroupPrincipalPolicyRef,
    path_container_ids, recite_held_pinned_descendants, rekey_container,
};
use crate::sync::projections::query_container_writer_projections;
use crate::sync::projections_wire::{
    DecodedContainerProjectionItem, HeldProjectionCitations, MAX_WRITER_PROJECTION_BATCH_ITEMS,
};

/// What a look found out about a folder that is shared with a user by name.
#[derive(Debug, Clone)]
pub(super) enum DirectFolder {
    /// Its key is wrapped for everybody's current one, or the folder is gone.
    Settled,
    /// Something it builds on changed meanwhile. The next run tries it once more.
    TryAgain,
    /// It keeps its key until the next look.
    Refused(super::shared_org_rotation_refusals::KeyRefusal),
}

/// The keys of this user and the groups, as they stand.
struct CurrentGroups {
    author: ContainerMutationAuthor,
    caller_keys: CallerUnwrapKeys,
    policies: StringMap<GroupPrincipalPolicyRef>,
}

impl CurrentGroups {
    fn load<S, H, K>(
        storage: &mut S,
        client: &mut AdminHttpClient<'_, H, K>,
        trust: &ResolvedRotationTrust,
        actor: &PersonalOrgRotationActor<'_>,
        run: &RotationRun<'_>,
        organization: &LoadedOrganization,
    ) -> Result<Self, SyncError>
    where
        S: StoragePort + ?Sized,
        H: HttpPort + ?Sized,
        K: ClockPort + ?Sized,
    {
        let mut caller_keys = CallerUnwrapKeys {
            user_secret_keys_by_fingerprint: actor.user_secret_keys_by_fingerprint.clone(),
            group_secret_keys_by_epoch_id: StringMap::new(),
        };
        let mut policies = StringMap::new();
        for head in &organization.descriptor.group_heads {
            if trust.unreadable_groups.contains(&head.principal_id) {
                continue;
            }
            let id = &head.principal_id;
            let summary = load_group(storage, client, trust, run, organization, id)?;
            let policy = build_group_policy_ref(&summary, None);
            let snapshot = parse_snapshot_from_summary(&summary)?;
            file_group_keys(&snapshot, &policy, &mut caller_keys);
            let _ = policies.insert(id.clone(), policy);
        }
        Ok(Self {
            author: ContainerMutationAuthor {
                organization_id: run.organization_id.to_owned(),
                signer_user_id: actor.user_id.to_owned(),
                signer_device_id: actor.signer_device_id.to_owned(),
                signer_public_key: actor.signer_signing_public_key.to_vec(),
                signer_secret_key: Zeroizing::new(actor.signer_signing_secret_key.to_vec()),
            },
            caller_keys,
            policies,
        })
    }

    const fn context<'a>(
        &'a self,
        trust: &'a ResolvedRotationTrust,
        run: &'a RotationRun<'_>,
    ) -> ContainerMutationContext<'a> {
        ContainerMutationContext {
            author: &self.author,
            caller_keys: &self.caller_keys,
            user_targets: &trust.user_targets,
            user_chain_histories: Some(&trust.user_chain_histories),
            group_policies: &self.policies,
            signer_public_keys: &trust.writer_signers,
            now_iso: run.now_iso,
        }
    }
}

/// The folders that this look still has to read, those above others first. A user who never
/// replaced a key has no folder that is wrapped for an old one, so nothing is read for
/// them.
pub(super) fn folders_to_read<S: StoragePort + ?Sized>(
    storage: &mut S,
    trust: &ResolvedRotationTrust,
    look: &UnfinishedKeyLook,
    organization_id: &str,
) -> Result<Vec<String>, SyncError> {
    let replaced_a_key = |user_id: &str| {
        let target = trust.user_targets.get(user_id);
        target.is_some_and(|target| target.user_key_epoch > 1)
    };
    let mut folders: Vec<(i64, String)> = Vec::new();
    for grant in load_org_container_grants(storage, organization_id)? {
        let is_open = matches!(
            look.direct_folders.get(&grant.container_id),
            None | Some(DirectFolder::TryAgain)
        );
        if let OrgContainerGrantSubject::User { id, .. } = &grant.subject
            && is_open
            && replaced_a_key(id)
        {
            folders.push((grant.depth, grant.container_id));
        }
    }
    tearleads_core::canonical::sort_stable(&mut folders);
    folders.dedup();
    Ok(folders.into_iter().map(|(_, id)| id).collect())
}

fn leaf_state(projection: &Value) -> Option<&Value> {
    projection.get("path")?.as_array()?.last()?.get("state")
}

/// Whom the key of the verified folder is wrapped for by name, and for which key.
fn wrapped_people(projection: &Value) -> Result<Vec<WrappedMember>, SyncError> {
    let heads = leaf_state(projection)
        .and_then(|state| state.get("referencedUserDeviceHeads")?.as_array())
        .ok_or_else(|| SyncError::protocol("a folder does not say whose keys it is wrapped for"))?;
    let read = |head: &Value| {
        Some(WrappedMember {
            user_id: head.get("userId")?.as_str()?.to_owned(),
            user_key_epoch: head.get("userKeyEpoch")?.as_u64()?,
            member_key_fingerprint: head.get("keyFingerprint")?.as_str()?.to_owned(),
        })
    };
    heads
        .iter()
        .map(|head| {
            read(head).ok_or_else(|| SyncError::protocol("a folder names a user without a key"))
        })
        .collect()
}

/// Verifies that `projection` is the folder `folder_id` and returns whether its key is
/// wrapped for a replaced one.
fn is_outdated<S: StoragePort + ?Sized>(
    storage: &mut S,
    ctx: &ContainerMutationContext<'_>,
    trust: &ResolvedRotationTrust,
    folder_id: &str,
    projection: &Value,
) -> Result<bool, SyncError> {
    let organization_id = ctx.author.organization_id.as_str();
    ctx.accept(storage, projection).map_err(|err| {
        explain_refused_folder(
            storage,
            err,
            projection,
            organization_id,
            ctx.group_policies,
            &trust.unreadable_groups,
        )
    })?;
    let signed = |field| leaf_state(projection)?.get(field)?.as_str();
    if signed("containerId") != Some(folder_id) {
        return Err(SyncError::protocol("the server shows another folder"));
    }
    if signed("organizationId") != Some(organization_id) {
        return Err(SyncError::protocol(
            "the server lists a folder of another organization",
        ));
    }
    Ok(has_outdated_member(&wrapped_people(projection)?, trust))
}

/// Whether reading the organization and the folder again can settle `err`.
const fn may_settle(err: &SyncError) -> bool {
    matches!(
        err,
        SyncError::HttpStatus { status: 409, .. }
            | SyncError::RecipientBehind(_)
            | SyncError::PeopleUnread(_)
            | SyncError::SignersUnread(_)
            | SyncError::MembersChanged
            | SyncError::ContainerKekRepairRequired { .. }
    )
}

/// Leaves a folder with its key, so that it stops neither the others nor the look. Fails
/// only if `err` says nothing about the folder.
fn leave_folder<S: StoragePort + ?Sized>(
    storage: &mut S,
    api_origin: &str,
    look: &mut UnfinishedKeyLook,
    run: &RotationRun<'_>,
    folder_id: &str,
    user_id: Option<String>,
    err: SyncError,
) -> Result<(), SyncError> {
    if may_settle(&err) {
        if !look.direct_folders.contains_key(folder_id) {
            let _ = look
                .direct_folders
                .insert(folder_id.to_owned(), DirectFolder::TryAgain);
            return Ok(());
        }
    } else if is_temporary(&err) {
        return Err(err);
    }
    refuse_folder(storage, api_origin, look, run, folder_id, user_id, err);
    Ok(())
}

/// Who of `people` may not get the key, and why.
fn refused_person(
    look: &UnfinishedKeyLook,
    trust: &ResolvedRotationTrust,
    people: &[WrappedMember],
) -> Option<(String, SyncError)> {
    let person = people
        .iter()
        .find(|person| !trust.user_targets.contains_key(&person.user_id))?;
    let why = look.refused.get(&person.user_id).map_or_else(
        || "they are no member of the organization".to_owned(),
        ToString::to_string,
    );
    let err = SyncError::Protocol(format!(
        "a folder is shared with {}, whose key cannot be used: {why}",
        person.user_id
    ));
    Some((person.user_id.clone(), err))
}

/// Gives every folder a new key that is wrapped for a key which its user has replaced.
/// The groups have to be current: a run that rotated one has read an older organization.
///
/// `renewed` gets the folders that have a new key, also if this fails later.
///
/// # Errors
/// Returns [`SyncError`] if a read or a change failed for a reason that has nothing to do
/// with the folder.
#[allow(clippy::too_many_arguments)]
pub(super) fn renew_directly_shared_folders<S, H, K, R, C>(
    storage: &mut S,
    client: &mut AdminHttpClient<'_, H, K>,
    crypto: &C,
    rng: &mut R,
    held: &mut HeldProjectionCitations,
    trust: &mut ResolvedRotationTrust,
    look: &mut UnfinishedKeyLook,
    actor: &PersonalOrgRotationActor<'_>,
    run: &RotationRun<'_>,
    organization: &LoadedOrganization,
    effects: &mut PersonalOrgRotationEffects,
    renewed: &mut Vec<String>,
) -> Result<Progress, SyncError>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
    R: RngPort + ?Sized,
    C: BulkCryptoPort + ?Sized,
{
    let api_origin = client.as_sync_client().api_origin().to_owned();
    let mut groups = None;
    loop {
        let mut batch = folders_to_read(storage, trust, look, run.organization_id)?;
        if batch.is_empty() {
            return Ok(Progress::Done);
        }
        if client.as_sync_client().requests_sent() >= run.stop_at {
            return Ok(Progress::OutOfRequests);
        }
        batch.truncate(MAX_WRITER_PROJECTION_BATCH_ITEMS);
        let groups = match &mut groups {
            Some(groups) => &*groups,
            none => &*none.insert(CurrentGroups::load(
                storage,
                client,
                trust,
                actor,
                run,
                organization,
            )?),
        };
        let outdated = read_folders(
            storage,
            client,
            held,
            trust,
            look,
            run,
            groups,
            &api_origin,
            &batch,
        )?;
        let mut changed = StringSet::new();
        for (folder_id, projection) in outdated {
            // Its own key or one above it has just changed, so it is read again.
            if path_container_ids(&projection)
                .iter()
                .any(|id| changed.contains(id))
            {
                continue;
            }
            let people = wrapped_people(&projection)?;
            let user_ids: Vec<String> = people.iter().map(|it| it.user_id.clone()).collect();
            if client.as_sync_client().requests_sent() >= run.stop_at
                || admit_recipients(storage, client, trust, look, run, user_ids)?
                    == Progress::OutOfRequests
            {
                return Ok(Progress::OutOfRequests);
            }
            if let Some((user_id, err)) = refused_person(look, trust, &people) {
                let user_id = Some(user_id);
                leave_folder(storage, &api_origin, look, run, &folder_id, user_id, err)?;
                continue;
            }
            let ctx = groups.context(trust, run);
            let result = rekey_container(
                storage,
                client.as_sync_client_mut(),
                crypto,
                rng,
                held,
                &projection,
                None,
                &ctx,
                &mut effects.new_keks,
            );
            let rekeyed = match result {
                Ok(rekeyed) => rekeyed,
                Err(err) => {
                    leave_folder(storage, &api_origin, look, run, &folder_id, None, err)?;
                    continue;
                }
            };
            let carried = rekeyed.ack.carried_rekeys.iter();
            let mut new: Vec<String> = carried.map(|ack| ack.container_id.clone()).collect();
            new.push(folder_id.clone());
            changed.extend(new.iter().cloned());
            effects.evicted_container_ids.extend(new.iter().cloned());
            renewed.push(folder_id.clone());
            let _ = look.direct_folders.insert(folder_id, DirectFolder::Settled);
            let recited = recite_held_pinned_descendants(
                storage,
                client.as_sync_client_mut(),
                rng,
                run.organization_id,
                &new,
                &ctx,
            )?;
            effects.evicted_container_ids.extend(recited);
        }
        // The organization has to be read again before those are tried once more.
        if look
            .direct_folders
            .values()
            .any(|folder| matches!(folder, DirectFolder::TryAgain))
        {
            return Ok(Progress::OutOfRequests);
        }
    }
}

/// Reads and verifies the folders of `batch`, and returns those with an outdated key.
#[allow(clippy::too_many_arguments)]
fn read_folders<S, H, K>(
    storage: &mut S,
    client: &mut AdminHttpClient<'_, H, K>,
    held: &mut HeldProjectionCitations,
    trust: &ResolvedRotationTrust,
    look: &mut UnfinishedKeyLook,
    run: &RotationRun<'_>,
    groups: &CurrentGroups,
    api_origin: &str,
    batch: &[String],
) -> Result<Vec<(String, Value)>, SyncError>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
{
    let ctx = groups.context(trust, run);
    let served =
        query_container_writer_projections(client.as_sync_client_mut(), batch, false, held)?;
    let mut outdated = Vec::new();
    for item in served.results {
        let (folder_id, found) = match item {
            DecodedContainerProjectionItem::Projection {
                container_id,
                projection,
                ..
            } => match is_outdated(storage, &ctx, trust, &container_id, &projection) {
                Ok(true) => {
                    outdated.push((container_id, projection));
                    continue;
                }
                Ok(false) => (container_id, Ok(())),
                Err(err) => (container_id, Err(err)),
            },
            DecodedContainerProjectionItem::Failure {
                container_id,
                failure,
            } => {
                let is_gone = says_deleted(&failure);
                let found = if is_gone { Ok(()) } else { Err(failure.into()) };
                (container_id, found)
            }
        };
        match found {
            Ok(()) => {
                let _ = look.direct_folders.insert(folder_id, DirectFolder::Settled);
            }
            Err(err) => leave_folder(storage, api_origin, look, run, &folder_id, None, err)?,
        }
    }
    Ok(outdated)
}
