//! Gives a folder a new key before it is shared again with somebody who replaced theirs.
//!
//! See [`super::super::people_with_newer_keys`]: the share is the last moment at which the
//! folder still says that a removed device opens its key.

use serde_json::Value;
use tearleads_client::ports::{BulkCryptoPort, ClockPort, HttpPort, RngPort, StoragePort};

use super::super::SyncError;
use super::super::mutations::UserEncryptionTarget;
use super::super::mutations::stale_levels::path_states;
use super::super::people_with_newer_keys::{lowers_access, names_older_key};
use super::super::recipient_checkpoints::Recipient;
use super::super::step_recipient_refresh::{MutationPorts, OutdatedRecipients, RecipientReads};
use super::super::step_repair::RepairDocumentAncestorsStep;

fn leaf_names_older_key(projection: &Value, user: &UserEncryptionTarget) -> bool {
    let leaf = path_states(projection).last();
    leaf.is_some_and(|state| names_older_key(state, user))
}

impl<S, H, K, C, R> MutationPorts<'_, '_, S, H, K, C, R>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
    C: BulkCryptoPort + ?Sized,
    R: RngPort + ?Sized,
{
    /// The folder `container_id` with a new key, if `projection` names an older key of
    /// `user` than this one. That copy may be unverified. Returns `None` if it names none,
    /// and also if the folder got no key but `access_level` is less than they have: that must
    /// not wait for a key.
    ///
    /// # Errors
    /// Returns [`SyncError::FolderKeyNotRenewed`] if it got no key.
    pub fn folder_for_share(
        &mut self,
        container_id: &str,
        projection: &Value,
        user: &UserEncryptionTarget,
        access_level: &str,
        now_iso: &str,
    ) -> Result<Option<Value>, SyncError> {
        if !leaf_names_older_key(projection, user) {
            return Ok(None);
        }
        let reason = match self.renewed_for(container_id, user, now_iso) {
            Ok(folder) => return Ok(Some(folder)),
            Err(reason) => reason,
        };
        let leaf = path_states(projection).last();
        if leaf.is_some_and(|state| lowers_access(state, &user.user_id, access_level)) {
            return Ok(None);
        }
        Err(SyncError::FolderKeyNotRenewed {
            container_id: container_id.to_owned(),
            reason: Box::new(reason),
        })
    }

    /// The verified folder once it names this key of `user`, or a newer one. After a
    /// conflict it is read and asked for again, once.
    fn renewed_for(
        &mut self,
        container_id: &str,
        user: &UserEncryptionTarget,
        now_iso: &str,
    ) -> Result<Value, SyncError> {
        let held = self.exec.user_targets().get(&user.user_id);
        if held.is_none_or(|held| held.user_key_epoch < user.user_key_epoch) {
            let behind = SyncError::RecipientBehind(Recipient::User(user.user_id.clone()));
            let _ = self.refresh_named_by(&behind, &mut RecipientReads::default(), now_iso)?;
        }
        let mut is_last = false;
        loop {
            // The user asks for this one, whatever became of it before.
            self.exec.kept_folder_keys.forget(container_id);
            let mut step = RepairDocumentAncestorsStep::of_unread_folder(container_id.to_owned());
            let folder = self.run_repair_step(&mut step, now_iso)?;
            if !leaf_names_older_key(&folder, user) {
                return Ok(folder);
            }
            let refusal = step.refusal.unwrap_or_else(|| {
                let container_id = container_id.to_owned();
                SyncError::ContainerKekRepairRequired { container_id }
            });
            let is_conflict = matches!(refusal, SyncError::HttpStatus { status: 409, .. });
            if is_last || !is_conflict {
                return Err(refusal);
            }
            // Somebody else in the folder may have replaced their key as well.
            let _ = self.read_again(OutdatedRecipients::people_of(&folder), now_iso)?;
            is_last = true;
        }
    }
}
