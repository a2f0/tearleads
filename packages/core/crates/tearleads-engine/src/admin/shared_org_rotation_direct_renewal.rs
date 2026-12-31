//! How one folder that is shared with a user by name gets its new key, or keeps the one it
//! has. See [`super::shared_org_rotation_direct`].

use tearleads_client::ports::{BulkCryptoPort, ClockPort, HttpPort, RngPort, StoragePort};
use tearleads_core::canonical::{StringMap, StringSet};

use super::member_key_look::UnfinishedKeyLook;
use super::personal_org_rotation_trust::ResolvedRotationTrust;
use super::shared_org_rotation::{KeyRenewal, ROTATION_OPERATION};
use super::shared_org_rotation_current_groups::CurrentGroups;
use super::shared_org_rotation_direct::DirectFolder;
use super::shared_org_rotation_members::{Progress, admit_recipients};
use super::shared_org_rotation_refusals::refuse_folder;
use super::shared_org_rotation_served_folder::VerifiedFolderProjection;
use crate::sync::mutations::{
    SyncLanePorts, UserEncryptionTarget, is_missing_projection_signer, missing_projection_signer,
    recite_held_pinned_descendants, rekey_container,
};
use crate::sync::projections::query_container_writer_projections;
use crate::sync::projections_wire::{
    DecodedContainerProjectionItem, MAX_WRITER_PROJECTION_BATCH_ITEMS,
};
use crate::sync::recipient_checkpoints::Recipient;
use crate::sync::step_projection_checkpoints::{
    KeyingIncidentSubject, record_keying_security_incident,
};
use crate::sync::{SyncError, collect_missing_projection_signer_users};
/// Whether reading the organization and the folder again can settle `err`.
fn may_settle(err: &SyncError) -> bool {
    // Whoever signed the folder may have a new device since.
    is_missing_projection_signer(err)
        || err.is_http_status(409)
        || matches!(
            err,
            SyncError::RecipientBehind(_)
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
    pub(super) fn renew_or_leave(
        &mut self,
        groups: &CurrentGroups,
        folder_id: &str,
        projection: &VerifiedFolderProjection,
        renewed: &mut Vec<String>,
    ) -> Result<Progress, SyncError> {
        let mut people = projection.named_people();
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
            match self.renew_folder(groups, folder_id, projection, renewed) {
                Ok(new) => {
                    for id in &new {
                        self.note_folder(id, DirectFolder::Settled);
                    }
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

    /// Gives the folder a new key, and returns the folders that this settles.
    fn renew_folder(
        &mut self,
        groups: &CurrentGroups,
        folder_id: &str,
        projection: &VerifiedFolderProjection,
        renewed: &mut Vec<String>,
    ) -> Result<Vec<String>, SyncError> {
        let targets = self.admitted_targets();
        let keys_before = self.effects.new_keks.len();
        let sink =
            std::cell::RefCell::new(crate::sync::executor::SignedAccessSideEffects::default());
        // It reads the folder again if a folder above it has just changed.
        let client = self.client.as_sync_client_mut();
        let mut lane = SyncLanePorts::new(self.storage, client, self.crypto, self.rng, self.held);
        let rekeyed = rekey_container(
            &mut lane,
            projection.as_wire(),
            None,
            &groups.context(self.trust, &targets, self.run, &sink),
            &mut self.effects.new_keks,
        );
        self.effects.signed_access.merge(sink.into_inner());
        // Folders above it may have been outdated and have new keys as well, even if this one
        // was refused then.
        let above = match &rekeyed {
            Ok(rekeyed) => projection.changed_above(rekeyed),
            Err(_) if self.effects.new_keks.len() > keys_before => projection.folders_above(),
            Err(_) => Vec::new(),
        };
        self.note_new_keys(above, renewed);
        let rekeyed = rekeyed?;
        let carried = rekeyed.ack.carried_rekeys.into_iter();
        let mut new: Vec<String> = carried.map(|ack| ack.container_id).collect();
        new.push(folder_id.to_owned());
        self.note_new_keys(new.clone(), renewed);
        Ok(new)
    }

    /// Tells the caller of new keys, who has to read the copies of `folder_ids` again, and
    /// lets the folders below cite them.
    fn note_new_keys(&mut self, mut folder_ids: Vec<String>, renewed: &mut Vec<String>) {
        renewed.extend(folder_ids.iter().cloned());
        let evicted = &mut self.effects.evicted_container_ids;
        evicted.extend(folder_ids.iter().cloned());
        folder_ids.retain(|id| !self.look.to_recite.contains(id));
        self.look.to_recite.extend(folder_ids);
    }

    /// Lets the folders below the new keys that this install holds cite them. That stays
    /// due if it fails for a moment. Otherwise they do it with their next change, and the
    /// look has to end.
    pub(super) fn recite_below_new_keys(
        &mut self,
        groups: &CurrentGroups,
    ) -> Result<(), SyncError> {
        let targets = self.admitted_targets();
        let sink =
            std::cell::RefCell::new(crate::sync::executor::SignedAccessSideEffects::default());
        let recited = recite_held_pinned_descendants(
            self.storage,
            self.client.as_sync_client_mut(),
            self.rng,
            self.run.organization_id,
            &self.look.to_recite,
            &groups.context(self.trust, &targets, self.run, &sink),
        );
        self.effects.signed_access.merge(sink.into_inner());
        match recited {
            Ok(recited) => self.effects.evicted_container_ids.extend(recited),
            Err(err) if err.is_temporary() => return Err(err),
            Err(err) => {
                let api_origin = self.client.as_sync_client().api_origin().to_owned();
                let subject = KeyingIncidentSubject {
                    trust_domain: Some(&api_origin),
                    operation: ROTATION_OPERATION,
                    object_kind: "container",
                    object_id: self.look.to_recite.first().map(String::as_str),
                    organization_id: Some(self.run.organization_id),
                };
                record_keying_security_incident(self.storage, &subject, &err, self.run.now_iso);
            }
        }
        self.look.to_recite.clear();
        Ok(())
    }

    /// Whose devices this look does not know well enough, if `err` is about that: whoever
    /// signed a folder, or gets the key of one above or below.
    fn people_to_read_again(&mut self, err: &SyncError) -> Result<Vec<String>, SyncError> {
        let folder_ids = match err {
            SyncError::SignersUnread(folder_ids) => folder_ids,
            SyncError::PeopleUnread(people) => return Ok(people.keys().cloned().collect()),
            SyncError::RecipientBehind(Recipient::User(user_id)) => {
                return Ok(vec![user_id.clone()]);
            }
            _ => {
                let signer = missing_projection_signer(err);
                return Ok(signer.map(str::to_owned).into_iter().collect());
            }
        };
        let mut signers = Vec::new();
        for batch in folder_ids.chunks(MAX_WRITER_PROJECTION_BATCH_ITEMS) {
            let client = self.client.as_sync_client_mut();
            let served =
                query_container_writer_projections(self.storage, client, batch, self.held)?;
            for item in served.results {
                if let DecodedContainerProjectionItem::Projection { projection, .. } = item {
                    let known = &self.trust.writer_signers;
                    signers.extend(collect_missing_projection_signer_users(
                        crate::sync::ServedProjectionRef::from_wire(&projection),
                        known,
                    ));
                }
            }
        }
        Ok(signers)
    }

    /// Leaves a folder with its key, so that it stops neither the others nor the look.
    /// Fails only if `err` says nothing about the folder. `people` are those whose devices
    /// matter for it.
    pub(super) fn leave_folder(
        &mut self,
        folder_id: &str,
        people: &StringSet,
        user_id: Option<String>,
        err: SyncError,
    ) -> Result<(), SyncError> {
        if may_settle(&err) {
            if !self.look.direct_folders.contains_key(folder_id) {
                self.note_folder(folder_id, DirectFolder::TryAgain);
                // Somebody may have changed their devices since they were read. A server that
                // refuses a change does not say who.
                let is_unclear = matches!(err, SyncError::HttpStatus(_));
                self.look
                    .forget_chains(|user_id| is_unclear || people.contains(user_id));
                return Ok(());
            }
        } else if err.is_temporary() {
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
}
