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

use super::granted_folders::says_deleted;
use super::member_key_look::UnfinishedKeyLook;
use super::personal_org_rotation_trust::ResolvedRotationTrust;
use super::shared_org_rotation::{KeyRenewal, ROTATION_OPERATION};
use super::shared_org_rotation_current_groups::CurrentGroups;
use super::shared_org_rotation_members::{Progress, admit_recipients};
use super::shared_org_rotation_refusals::{is_temporary, may_be_outdated, refuse_folder};
use super::shared_org_rotation_served_folder::{
    changed_above, check_organization, folders_above, named_people, wrapped_people,
};
use crate::sync::mutations::{
    ContainerMutationContext, UserEncryptionTarget, is_missing_projection_signer,
    missing_projection_signer, recite_held_pinned_descendants, rekey_container,
};
use crate::sync::projections::query_container_writer_projections;
use crate::sync::projections_wire::{
    DecodedContainerProjectionItem, MAX_WRITER_PROJECTION_BATCH_ITEMS,
};
use crate::sync::step_projection_checkpoints::record_keying_security_incident;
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

/// Verifies `projection` and returns whether its key may be wrapped for a replaced one.
fn is_outdated<S: StoragePort + ?Sized>(
    storage: &mut S,
    ctx: &ContainerMutationContext<'_>,
    look: &UnfinishedKeyLook,
    trust: &ResolvedRotationTrust,
    projection: &Value,
) -> Result<bool, SyncError> {
    check_organization(projection, &ctx.author.organization_id)?;
    ctx.accept(storage, projection)?;
    Ok(may_be_outdated(look, trust, &wrapped_people(projection)?))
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
    /// read for them. Nobody knows that of a refused member whose devices could not be read.
    fn folders_to_read(&mut self) -> Result<Vec<String>, SyncError> {
        let replaced_a_key = |user_id: &str| {
            if let Some(target) = self.trust.user_targets.get(user_id) {
                return target.user_key_epoch > 1;
            }
            let chain = self.look.chain_of(user_id);
            self.look.refused.contains_key(user_id)
                && chain.is_none_or(|chain| chain.synced.chain.head_key_epoch > 1.0)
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
            let is_due = |id: &String| {
                let found = self.look.direct_folders.get(id);
                matches!(found, Some(DirectFolder::TryAgain))
            };
            if batch.iter().any(is_due) {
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

    fn is_admitted(&self, user_id: &str) -> bool {
        user_id == self.run.user_id || self.look.admitted.contains(user_id)
    }

    /// The keys that a new folder key may be wrapped for. A key that was read with a pin
    /// made on first sight is none of them until somebody vouches for its owner.
    fn admitted_targets(&self) -> StringMap<UserEncryptionTarget> {
        let targets = self.trust.user_targets.iter();
        targets
            .filter(|(user_id, _)| self.is_admitted(user_id))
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
                    renewed.extend(new);
                    return Ok(Progress::Done);
                }
                // Folders above or below it get new keys with it, and they are shared with
                // others, who have to be admitted too.
                Err(SyncError::PeopleUnread(others))
                    if others
                        .keys()
                        .any(|id| !admitted.contains(id) && !self.is_admitted(id)) =>
                {
                    people = others.keys().cloned().collect();
                    admitted.extend(people.iter().cloned());
                }
                Err(err) => {
                    // It is tried only once more, and then nobody is read again.
                    if !self.look.direct_folders.contains_key(folder_id) {
                        admitted.extend(self.people_to_read_again(&err)?);
                    }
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
        let keys_before = self.effects.new_keks.len();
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
        );
        // Folders above it may have been outdated and have new keys as well, even if this one
        // was refused then.
        self.note_new_keys(match &rekeyed {
            Ok(rekeyed) => changed_above(projection, &rekeyed.writer_projection),
            Err(_) if self.effects.new_keks.len() > keys_before => folders_above(projection),
            Err(_) => Vec::new(),
        });
        let rekeyed = rekeyed?;
        let carried = rekeyed.ack.carried_rekeys.into_iter();
        let mut new: Vec<String> = carried.map(|ack| ack.container_id).collect();
        new.push(folder_id.to_owned());
        self.note_new_keys(new.clone());
        Ok(new)
    }

    /// Has the copies of `folder_ids` read again, and lets the folders below cite them.
    fn note_new_keys(&mut self, mut folder_ids: Vec<String>) {
        let evicted = &mut self.effects.evicted_container_ids;
        evicted.extend(folder_ids.iter().cloned());
        folder_ids.retain(|id| !self.look.to_recite.contains(id));
        self.look.to_recite.extend(folder_ids);
    }

    /// Lets the folders below the new keys that this install holds cite them. That stays
    /// due if it fails for a moment. Otherwise they do it with their next change, and the
    /// look has to end.
    fn recite_below_new_keys(&mut self, groups: &CurrentGroups) -> Result<(), SyncError> {
        let targets = self.admitted_targets();
        let recited = recite_held_pinned_descendants(
            self.storage,
            self.client.as_sync_client_mut(),
            self.rng,
            self.run.organization_id,
            &self.look.to_recite,
            &groups.context(self.trust, &targets, self.run),
        );
        match recited {
            Ok(recited) => self.effects.evicted_container_ids.extend(recited),
            Err(err) if is_temporary(&err) => return Err(err),
            Err(err) => {
                let api_origin = self.client.as_sync_client().api_origin().to_owned();
                record_keying_security_incident(
                    self.storage,
                    Some(&api_origin),
                    ROTATION_OPERATION,
                    "container",
                    self.look.to_recite.first().map(String::as_str),
                    Some(self.run.organization_id),
                    &err,
                    self.run.now_iso,
                );
            }
        }
        self.look.to_recite.clear();
        Ok(())
    }

    /// Whose devices this look does not know well enough, if `err` is about that: whoever
    /// signed a folder, or gets the key of one above or below.
    fn people_to_read_again(&mut self, err: &SyncError) -> Result<Vec<String>, SyncError> {
        if let SyncError::PeopleUnread(people) = err {
            return Ok(people.keys().cloned().collect());
        }
        let SyncError::SignersUnread(folder_ids) = err else {
            let signer = missing_projection_signer(err);
            return Ok(signer.map(str::to_owned).into_iter().collect());
        };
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
                    match is_outdated(self.storage, &ctx, self.look, self.trust, &projection) {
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
        // The server may answer in another order.
        let place = |id: &String| batch.iter().position(|asked| asked == id);
        outdated.sort_by_key(|(id, _)| place(id));
        Ok(outdated)
    }
}
