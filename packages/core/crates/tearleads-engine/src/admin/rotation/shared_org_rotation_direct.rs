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
use tearleads_core::canonical::{StringSet, sort_stable_by_key};

use super::member_key_look::UnfinishedKeyLook;
use super::personal_org_rotation_trust::ResolvedRotationTrust;
use super::shared_org_rotation::KeyRenewal;
use super::shared_org_rotation_current_groups::CurrentGroups;
use super::shared_org_rotation_members::Progress;
use super::shared_org_rotation_refusals::may_be_outdated;
use super::shared_org_rotation_served_folder::{
    UnverifiedServedFolderWire, VerifiedFolderProjection, unverified_named_people,
};
use crate::sync::mutations::ContainerMutationContext;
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

/// Verifies `projection` and returns it when its key may be wrapped for a replaced one.
fn verify_if_outdated<S: StoragePort + ?Sized>(
    storage: &mut S,
    ctx: &ContainerMutationContext<'_>,
    look: &UnfinishedKeyLook,
    trust: &ResolvedRotationTrust,
    projection: Value,
) -> Result<Option<VerifiedFolderProjection>, (Value, SyncError)> {
    let verified = VerifiedFolderProjection::verify(storage, ctx, projection)?;
    let people = match verified.wrapped_people() {
        Ok(people) => people,
        Err(err) => return Err((verified.as_value().clone(), err)),
    };
    if may_be_outdated(look, trust, &people) {
        Ok(Some(verified))
    } else {
        Ok(None)
    }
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
        // Nothing vouches for the depth, which may differ between the people of a folder.
        let mut listed = StringSet::new();
        folders.retain(|(_, id)| listed.insert(id.clone()));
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

    pub(super) fn is_out_of_requests(&mut self) -> bool {
        self.client.as_sync_client().requests_sent() >= self.run.stop_at
    }

    pub(super) fn note_folder(&mut self, folder_id: &str, found: DirectFolder) {
        let _ = self.look.direct_folders.insert(folder_id.to_owned(), found);
    }

    /// Reads and verifies the folders of `batch`, and returns those with an outdated key.
    fn read_folders(
        &mut self,
        groups: &CurrentGroups,
        batch: &[String],
    ) -> Result<Vec<(String, VerifiedFolderProjection)>, SyncError> {
        let served = query_container_writer_projections(
            self.storage,
            self.client.as_sync_client_mut(),
            batch,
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
                    people.extend(unverified_named_people(
                        UnverifiedServedFolderWire::from_wire(&projection),
                    ));
                    let sink = std::cell::RefCell::new(
                        crate::sync::executor::SignedAccessSideEffects::default(),
                    );
                    let ctx = groups.context(self.trust, &self.trust.user_targets, self.run, &sink);
                    let outdated_res =
                        verify_if_outdated(self.storage, &ctx, self.look, self.trust, projection);
                    self.effects.signed_access.merge(sink.into_inner());
                    match outdated_res {
                        Ok(Some(verified)) => {
                            outdated.push((container_id, verified));
                            continue;
                        }
                        Ok(None) => (container_id, Ok(())),
                        Err((raw_projection, err)) => {
                            let known = &self.trust.writer_signers;
                            people.extend(collect_missing_projection_signer_users(
                                crate::sync::ServedProjectionRef::from_wire(&raw_projection),
                                known,
                            ));
                            (container_id, Err(err))
                        }
                    }
                }
                DecodedContainerProjectionItem::Failure {
                    container_id,
                    failure,
                    ..
                } if failure.says_deleted() => (container_id, Ok(())),
                DecodedContainerProjectionItem::Failure {
                    container_id,
                    failure,
                    ..
                } => (container_id, Err(failure.into())),
            };
            match is_settled {
                Ok(()) => self.note_folder(&folder_id, DirectFolder::Settled),
                Err(err) => self.leave_folder(&folder_id, &people, None, err)?,
            }
        }
        // The server may answer in another order.
        let place = |id: &String| batch.iter().position(|asked| asked == id);
        sort_stable_by_key(&mut outdated, |(id, _)| place(id));
        Ok(outdated)
    }
}
