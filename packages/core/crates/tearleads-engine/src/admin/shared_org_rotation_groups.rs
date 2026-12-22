//! Finds the groups of a shared organization whose key is wrapped for an old one.

use std::sync::Arc;

use tearleads_client::ports::{BulkCryptoPort, ClockPort, HttpPort, RngPort, StoragePort};
use tearleads_core::canonical::StringSet;

use super::member_key_look::{UnfinishedKeyLook, WrappedMember};
use super::personal_org_rotation_trust::{ResolvedRotationTrust, find_group_head_hash};
use super::policy_snapshot::parse_snapshot_from_summary;
use super::policy_types::OrganizationAuthorityDescriptor;
use super::shared_org_rotation::{KeyRenewal, has_outdated_member};
use super::shared_org_rotation_members::{Progress, admit_recipients, read_member_keys};
use super::shared_org_rotation_policies::load_group;
use super::shared_org_rotation_refusals::{is_temporary, refuse_group};
use crate::sync::SyncError;

/// The groups to rotate, in order. One that was refused before is left out. A
/// group with a member whose key was refused keeps its key, and so does every
/// group if that member is an administrator, because each rotation also gives the
/// organization a new key for them.
/// `Members` comes last: the look belongs to its state and starts again after it.
fn groups_to_rotate(
    look: &UnfinishedKeyLook,
    trust: &ResolvedRotationTrust,
    descriptor: &OrganizationAuthorityDescriptor,
) -> Vec<String> {
    let knows_all = |wraps: &[WrappedMember]| {
        wraps
            .iter()
            .all(|wrap| trust.member_targets.contains_key(&wrap.user_id))
    };
    let admins = find_group_head_hash(descriptor, &descriptor.admin_group_id)
        .and_then(|state_hash| look.wraps_of(state_hash));
    if !admins.is_some_and(knows_all) {
        return Vec::new();
    }
    let (mut first, mut others, mut last) = (Vec::new(), Vec::new(), Vec::new());
    for head in &descriptor.group_heads {
        let is_stale = !look.refused_groups.contains_key(&head.state_hash)
            && look
                .wraps_of(&head.state_hash)
                .is_some_and(|wraps| knows_all(wraps) && has_outdated_member(wraps, trust));
        if is_stale {
            let turn = match &head.principal_id {
                id if *id == descriptor.admin_group_id => &mut first,
                id if *id == descriptor.member_group_id => &mut last,
                _ => &mut others,
            };
            turn.push(head.principal_id.clone());
        }
    }
    first.append(&mut others);
    first.append(&mut last);
    first
}

impl<S, H, K, R, C> KeyRenewal<'_, '_, S, H, K, R, C>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
    R: RngPort + ?Sized,
    C: BulkCryptoPort + ?Sized,
{
    /// Reads what is missing and returns the groups to rotate, or `None` if the run
    /// has no requests left.
    pub(super) fn look_for_outdated_groups(&mut self) -> Result<Option<Vec<String>>, SyncError> {
        let progress_before = self.look.progress_counts();
        let requests_before = self.client.as_sync_client().requests_sent();
        let result = (|| -> Result<Option<Vec<String>>, SyncError> {
            let descriptor = &self.organization.descriptor;
            if self.read_groups()? == Progress::OutOfRequests {
                return Ok(None);
            }
            let mut member_ids = StringSet::new();
            for head in &descriptor.group_heads {
                for wrap in self.look.wraps_of(&head.state_hash).unwrap_or_default() {
                    let _ = member_ids.insert(wrap.user_id.clone());
                }
            }
            if read_member_keys(
                self.storage,
                self.client,
                self.trust,
                self.look,
                self.run,
                &member_ids,
            )? == Progress::OutOfRequests
            {
                return Ok(None);
            }
            if groups_to_rotate(self.look, self.trust, descriptor).is_empty() {
                return Ok(Some(Vec::new()));
            }
            let recipients = self.trust.member_targets.keys().cloned().collect();
            if admit_recipients(
                self.storage,
                self.client,
                self.trust,
                self.look,
                self.run,
                recipients,
            )? == Progress::OutOfRequests
            {
                return Ok(None);
            }
            let groups = groups_to_rotate(self.look, self.trust, descriptor);
            if !groups.is_empty()
                && self.client.as_sync_client().requests_sent() >= self.run.stop_at
            {
                return Ok(None);
            }
            Ok(Some(groups))
        })()?;
        self.look.check_stall(
            progress_before,
            requests_before,
            self.client.as_sync_client().requests_sent(),
            result.is_none(),
        )?;
        Ok(result)
    }

    /// Reads the members of every group. A read that failed ends the look with an
    /// error, because nobody knows then whether the group's key is outdated. A group
    /// whose policy was refused is left out, and the others go on.
    fn read_groups(&mut self) -> Result<Progress, SyncError> {
        for head in &self.organization.descriptor.group_heads {
            if self.look.groups.contains_key(&head.state_hash) {
                continue;
            }
            if self.look.unreadable_groups.contains(&head.state_hash) {
                let _ = self
                    .trust
                    .unreadable_groups
                    .insert(head.principal_id.clone());
                continue;
            }
            if self.client.as_sync_client().requests_sent() >= self.run.stop_at {
                return Ok(Progress::OutOfRequests);
            }
            let group_id = head.principal_id.as_str();
            let snapshot = load_group(
                self.storage,
                self.client,
                self.trust,
                self.run,
                self.organization,
                group_id,
            )
            .and_then(|summary| parse_snapshot_from_summary(&summary));
            let snapshot = match snapshot {
                Ok(snapshot) => snapshot,
                Err(err) if is_temporary(&err) => return Err(err),
                Err(err) => {
                    let api_origin = self.client.as_sync_client().api_origin().to_owned();
                    let group = (group_id, head.state_hash.as_str());
                    refuse_group(self.storage, &api_origin, self.look, self.run, group, err);
                    let _ = self.look.unreadable_groups.insert(head.state_hash.clone());
                    let _ = self.trust.unreadable_groups.insert(group_id.to_owned());
                    continue;
                }
            };
            let mut wraps = Vec::with_capacity(snapshot.member_envelopes.len());
            for envelope in snapshot.member_envelopes {
                wraps.push(WrappedMember {
                    user_id: envelope.user_id,
                    user_key_epoch: envelope.user_key_epoch,
                    member_key_fingerprint: envelope.member_key_fingerprint,
                });
            }
            let _ = self
                .look
                .groups
                .insert(head.state_hash.clone(), Arc::from(wraps));
        }
        Ok(Progress::Done)
    }
}
