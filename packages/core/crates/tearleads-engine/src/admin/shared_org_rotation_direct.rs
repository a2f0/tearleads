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
use tearleads_core::keying::{KeyingRefusal, KeyingVerificationCode};

use super::granted_folders::says_deleted;
use super::member_key_look::{UnfinishedKeyLook, WrappedMember};
use super::personal_org_rotation_trust::ResolvedRotationTrust;
use super::shared_org_rotation::{KeyRenewal, has_outdated_member};
use super::shared_org_rotation_current_groups::CurrentGroups;
use super::shared_org_rotation_members::{Progress, admit_recipients};
use super::shared_org_rotation_refusals::{
    explain_refused_change, explain_refused_folder, is_temporary, refuse_folder,
};
use crate::sync::mutations::{
    ContainerMutationContext, UserEncryptionTarget, is_missing_projection_signer,
    recite_held_pinned_descendants, rekey_container,
};
use crate::sync::projections::query_container_writer_projections;
use crate::sync::projections_wire::{
    DecodedContainerProjectionItem, MAX_WRITER_PROJECTION_BATCH_ITEMS,
};
use crate::sync::{SyncError, collect_missing_projection_signer_users};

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

/// Refuses a folder that is not in the organization whose directory lists it. An honest
/// server lists none, and nothing else may be learned from such a folder.
fn check_organization(projection: &Value, organization_id: &str) -> Result<(), SyncError> {
    let path = projection.get("path").and_then(Value::as_array);
    let is_elsewhere = path.into_iter().flatten().any(|level| {
        level
            .pointer("/state/organizationId")
            .and_then(Value::as_str)
            != Some(organization_id)
    });
    if is_elsewhere {
        return Err(SyncError::Keying(KeyingRefusal::verification(
            KeyingVerificationCode::ObjectMismatch,
            "the server listed a folder of another organization as one of this organization",
        )));
    }
    Ok(())
}

/// Verifies `projection` and returns whether its key is wrapped for a replaced one.
fn is_outdated<S: StoragePort + ?Sized>(
    storage: &mut S,
    ctx: &ContainerMutationContext<'_>,
    trust: &ResolvedRotationTrust,
    projection: &Value,
) -> Result<bool, SyncError> {
    check_organization(projection, &ctx.author.organization_id)?;
    ctx.accept(storage, projection).map_err(|err| {
        explain_refused_folder(
            storage,
            err,
            projection,
            &ctx.author.organization_id,
            ctx.group_policies,
            &trust.unreadable_groups,
        )
    })?;
    Ok(has_outdated_member(&wrapped_people(projection)?, trust))
}

/// Whether reading the organization and the folder again can settle `err`.
fn may_settle(err: &SyncError) -> bool {
    // Whoever signed the folder may have a new device since.
    is_missing_projection_signer(err)
        || matches!(
            err,
            SyncError::HttpStatus { status: 409, .. }
                | SyncError::RecipientBehind(_)
                | SyncError::PeopleUnread(_)
                | SyncError::SignersUnread(_)
                | SyncError::MembersChanged
                | SyncError::ContainerKekRepairRequired { .. }
        )
}

/// Who of `people` may not get the key, and why. They have been through
/// [`admit_recipients`].
fn refused_person(
    look: &UnfinishedKeyLook,
    trust: &ResolvedRotationTrust,
    people: &[String],
) -> Option<(String, SyncError)> {
    let user_id = people
        .iter()
        .find(|user_id| !trust.user_targets.contains_key(user_id))?;
    let why = look.refused.get(user_id).map_or_else(
        || "they are no member of the organization".to_owned(),
        ToString::to_string,
    );
    let err = SyncError::Protocol(format!(
        "a folder is shared with {user_id}, whose key cannot be used: {why}"
    ));
    Some((user_id.clone(), err))
}

/// The people that `projection` names, if it can be read. Nothing may have verified it.
fn named_people(projection: &Value) -> Vec<String> {
    let people = wrapped_people(projection).unwrap_or_default();
    people.into_iter().map(|person| person.user_id).collect()
}

impl<S, H, K, R, C> KeyRenewal<'_, '_, S, H, K, R, C>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
    R: RngPort + ?Sized,
    C: BulkCryptoPort + ?Sized,
{
    /// The folders that this look still has to read, those above others first. A user who
    /// never replaced a key has no folder that is wrapped for an old one, so nothing is
    /// read for them.
    fn folders_to_read(&mut self) -> Result<Vec<String>, SyncError> {
        let replaced_a_key = |user_id: &str| {
            let target = self.trust.user_targets.get(user_id);
            target.is_some_and(|target| target.user_key_epoch > 1)
        };
        let mut folders: Vec<(i64, String)> = Vec::new();
        for grant in load_org_container_grants(self.storage, self.run.organization_id)? {
            let is_open = matches!(
                self.look.direct_folders.get(&grant.container_id),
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

    /// Whether the folder phase has something left to do.
    pub(super) fn has_folder_work(&mut self) -> Result<bool, SyncError> {
        Ok(!self.look.to_recite.is_empty() || !self.folders_to_read()?.is_empty())
    }

    /// Gives every folder a new key that is wrapped for a key which its user has
    /// replaced. The groups have to be current: a run that rotated one has read an older
    /// organization.
    ///
    /// `renewed` gets the folders that have a new key, also if this fails later.
    ///
    /// # Errors
    /// Returns [`SyncError`] if a read or a change failed for a reason that has nothing
    /// to do with the folder.
    pub(super) fn renew_directly_shared_folders(
        &mut self,
        renewed: &mut Vec<String>,
    ) -> Result<Progress, SyncError> {
        let mut loaded = None;
        loop {
            let mut batch = self.folders_to_read()?;
            if batch.is_empty() && self.look.to_recite.is_empty() {
                return Ok(Progress::Done);
            }
            if self.is_out_of_requests() {
                return Ok(Progress::OutOfRequests);
            }
            let groups = self.current_groups(&mut loaded)?;
            if batch.is_empty() {
                self.recite_below_new_keys(groups)?;
                return Ok(Progress::Done);
            }
            batch.truncate(MAX_WRITER_PROJECTION_BATCH_ITEMS);
            for (folder_id, projection) in self.read_folders(groups, &batch)? {
                // It got its key together with a folder above it.
                let found = self.look.direct_folders.get(&folder_id);
                if matches!(found, Some(DirectFolder::Settled)) {
                    continue;
                }
                if self.renew_or_leave(groups, &folder_id, &projection, renewed)?
                    == Progress::OutOfRequests
                {
                    return Ok(Progress::OutOfRequests);
                }
            }
            // The organization has to be read again before those are tried once more.
            if self
                .look
                .direct_folders
                .values()
                .any(|folder| matches!(folder, DirectFolder::TryAgain))
            {
                return Ok(Progress::OutOfRequests);
            }
        }
    }

    fn current_groups<'g>(
        &mut self,
        loaded: &'g mut Option<CurrentGroups>,
    ) -> Result<&'g CurrentGroups, SyncError> {
        let groups = match loaded.take() {
            Some(groups) => groups,
            None => CurrentGroups::load(
                self.storage,
                self.client,
                self.trust,
                self.actor,
                self.run,
                self.organization,
            )?,
        };
        Ok(loaded.insert(groups))
    }

    /// The keys that a new folder key may be wrapped for. A key that was read with a pin
    /// made on first sight is none of them until somebody vouches for its owner.
    fn admitted_targets(&self) -> StringMap<UserEncryptionTarget> {
        let may_get_it =
            |user_id: &String| user_id == self.run.user_id || self.look.admitted.contains(user_id);
        let targets = self.trust.user_targets.iter();
        targets
            .filter(|(user_id, _)| may_get_it(user_id))
            .map(|(user_id, target)| (user_id.clone(), target.clone()))
            .collect()
    }

    /// Gives one folder a new key, or leaves it with the one it has.
    fn renew_or_leave(
        &mut self,
        groups: &CurrentGroups,
        folder_id: &str,
        projection: &Value,
        renewed: &mut Vec<String>,
    ) -> Result<Progress, SyncError> {
        let mut people = named_people(projection);
        let mut admitted: StringSet = people.iter().cloned().collect();
        loop {
            let progress = admit_recipients(
                self.storage,
                self.client,
                self.trust,
                self.look,
                self.run,
                people.clone(),
            )?;
            if progress == Progress::OutOfRequests || self.is_out_of_requests() {
                return Ok(Progress::OutOfRequests);
            }
            if let Some((user_id, err)) = refused_person(self.look, self.trust, &people) {
                self.leave_folder(folder_id, &admitted, Some(user_id), err)?;
                return Ok(Progress::Done);
            }
            match self.renew_folder(groups, folder_id, projection) {
                Ok(new) => {
                    for id in &new {
                        self.note_folder(id, DirectFolder::Settled);
                    }
                    self.effects.evicted_container_ids.extend(new.clone());
                    self.look.to_recite.extend(new.clone());
                    renewed.extend(new);
                    return Ok(Progress::Done);
                }
                // Folders above or below it get new keys with it, and they are shared with
                // others, who have to be admitted too.
                Err(SyncError::PeopleUnread(others))
                    if others.keys().any(|id| !admitted.contains(id)) =>
                {
                    people = others.keys().cloned().collect();
                    admitted.extend(people.iter().cloned());
                }
                Err(err) => {
                    if let SyncError::SignersUnread(folders) = &err {
                        admitted.extend(self.unread_signers(folders)?);
                    }
                    let err = explain_refused_change(err, &self.trust.unreadable_groups);
                    self.leave_folder(folder_id, &admitted, None, err)?;
                    return Ok(Progress::Done);
                }
            }
        }
    }

    fn is_out_of_requests(&mut self) -> bool {
        self.client.as_sync_client().requests_sent() >= self.run.stop_at
    }

    /// Gives the folder a new key, and returns the folders that have one now.
    fn renew_folder(
        &mut self,
        groups: &CurrentGroups,
        folder_id: &str,
        projection: &Value,
    ) -> Result<Vec<String>, SyncError> {
        let targets = self.admitted_targets();
        // It reads the folder again if a folder above it has just changed.
        let rekeyed = rekey_container(
            self.storage,
            self.client.as_sync_client_mut(),
            self.crypto,
            self.rng,
            self.held,
            projection,
            None,
            &groups.context(self.trust, &targets, self.run),
            &mut self.effects.new_keks,
        )?;
        let carried = rekeyed.ack.carried_rekeys.into_iter();
        let mut new: Vec<String> = carried.map(|ack| ack.container_id).collect();
        new.push(folder_id.to_owned());
        Ok(new)
    }

    /// Lets the folders below the new keys that this install holds cite them. That stays
    /// due if it fails.
    fn recite_below_new_keys(&mut self, groups: &CurrentGroups) -> Result<(), SyncError> {
        let targets = self.admitted_targets();
        let recited = recite_held_pinned_descendants(
            self.storage,
            self.client.as_sync_client_mut(),
            self.rng,
            self.run.organization_id,
            &self.look.to_recite,
            &groups.context(self.trust, &targets, self.run),
        )?;
        self.look.to_recite.clear();
        self.effects.evicted_container_ids.extend(recited);
        Ok(())
    }

    /// Who signed `folder_ids` with a device that this look does not know.
    fn unread_signers(&mut self, folder_ids: &[String]) -> Result<Vec<String>, SyncError> {
        let mut signers = Vec::new();
        for batch in folder_ids.chunks(MAX_WRITER_PROJECTION_BATCH_ITEMS) {
            let client = self.client.as_sync_client_mut();
            let served = query_container_writer_projections(client, batch, false, self.held)?;
            for item in served.results {
                if let DecodedContainerProjectionItem::Projection { projection, .. } = item {
                    let known = &self.trust.writer_signers;
                    signers.extend(collect_missing_projection_signer_users(&projection, known));
                }
            }
        }
        Ok(signers)
    }

    /// Leaves a folder with its key, so that it stops neither the others nor the look.
    /// Fails only if `err` says nothing about the folder. `people` are those whose devices
    /// matter for it.
    fn leave_folder(
        &mut self,
        folder_id: &str,
        people: &StringSet,
        user_id: Option<String>,
        err: SyncError,
    ) -> Result<(), SyncError> {
        if may_settle(&err) {
            if !self.look.direct_folders.contains_key(folder_id) {
                self.note_folder(folder_id, DirectFolder::TryAgain);
                // One of them may have changed their devices since they were read.
                self.look.forget_chains_of(people);
                return Ok(());
            }
        } else if is_temporary(&err) {
            return Err(err);
        }
        let api_origin = self.client.as_sync_client().api_origin().to_owned();
        refuse_folder(
            self.storage,
            &api_origin,
            self.look,
            self.run,
            folder_id,
            user_id,
            err,
        );
        Ok(())
    }

    fn note_folder(&mut self, folder_id: &str, found: DirectFolder) {
        let _ = self.look.direct_folders.insert(folder_id.to_owned(), found);
    }

    /// Reads and verifies the folders of `batch`, and returns those with an outdated key.
    fn read_folders(
        &mut self,
        groups: &CurrentGroups,
        batch: &[String],
    ) -> Result<Vec<(String, Value)>, SyncError> {
        let served = query_container_writer_projections(
            self.client.as_sync_client_mut(),
            batch,
            false,
            self.held,
        )?;
        let mut outdated = Vec::new();
        for item in served.results {
            let mut people = StringSet::new();
            let (folder_id, is_settled) = match item {
                DecodedContainerProjectionItem::Projection {
                    container_id,
                    projection,
                    ..
                } => {
                    people.extend(named_people(&projection));
                    let ctx = groups.context(self.trust, &self.trust.user_targets, self.run);
                    match is_outdated(self.storage, &ctx, self.trust, &projection) {
                        Ok(true) => {
                            outdated.push((container_id, projection));
                            continue;
                        }
                        Ok(false) => (container_id, Ok(())),
                        Err(err) => {
                            let known = &self.trust.writer_signers;
                            people.extend(collect_missing_projection_signer_users(
                                &projection,
                                known,
                            ));
                            (container_id, Err(err))
                        }
                    }
                }
                DecodedContainerProjectionItem::Failure {
                    container_id,
                    failure,
                } if says_deleted(&failure) => (container_id, Ok(())),
                DecodedContainerProjectionItem::Failure {
                    container_id,
                    failure,
                } => (container_id, Err(failure.into())),
            };
            match is_settled {
                Ok(()) => self.note_folder(&folder_id, DirectFolder::Settled),
                Err(err) => self.leave_folder(&folder_id, &people, None, err)?,
            }
        }
        Ok(outdated)
    }
}
