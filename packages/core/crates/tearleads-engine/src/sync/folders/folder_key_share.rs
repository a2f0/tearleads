//! Gives a folder a new key before it is shared again with somebody who replaced theirs.
//!
//! See [`crate::sync::trust::people_with_newer_keys`]: the share is the last moment at which the
//! folder still says that a removed device opens its key.

use serde_json::Value;
use tearleads_client::ports::{BulkCryptoPort, ClockPort, HttpPort, RngPort, StoragePort};

use crate::sync::mutations::UserEncryptionTarget;
use crate::sync::mutations::stale_levels::path_states;
use crate::sync::runner::executor::projection_org_id;
use crate::sync::steps::policy::step_projection_checkpoints::keying_incident_code;
use crate::sync::steps::repair::step_recipient_refresh::{
    MutationPorts, OutdatedRecipients, RecipientReads,
};
use crate::sync::steps::repair::step_repair::RepairDocumentAncestorsStep;
use crate::sync::transport::verified_read::as_contradiction;
use crate::sync::trust::people_with_newer_keys::{
    AskedPeopleEvent, lowers_access, names_older_key,
};
use crate::sync::trust::recipient_checkpoints::Recipient;
use crate::sync::{OwnDeviceFault, SyncError};

/// The folder that a share starts from.
#[derive(Debug)]
pub enum FolderForShare {
    /// It got a new key first.
    Renewed(Value),
    /// The one that was given. It needed no new key, or got none and the user gets less
    /// access than they have, which must not wait for one.
    AsGiven {
        /// What this device refused instead of making the key, if it did. The server may be
        /// at fault, so whoever shares the folder has to record it.
        refusal: Option<SyncError>,
    },
}

fn leaf_names_older_key(projection: &Value, user: &UserEncryptionTarget) -> bool {
    let leaf = path_states(projection).last();
    leaf.is_some_and(|state| names_older_key(state, user))
}

/// Whether the folder may get its key another time, and the `reason` why it got none now
/// tells no more than that.
const fn may_get_key_later(reason: &SyncError) -> bool {
    match reason {
        SyncError::HttpStatus(http) => matches!(http.status, 408 | 409 | 429 | 500..=599),
        other => other.is_transient_failure(),
    }
}

/// How a share goes on if the folder `container_id` got no key, for this `reason`.
fn without_a_key(
    container_id: &str,
    gives_less: bool,
    reason: SyncError,
) -> Result<FolderForShare, SyncError> {
    let reason = as_contradiction(reason);
    match reason {
        // This install signs no share either, and has to learn of its removal.
        SyncError::OwnDevice(OwnDeviceFault::Removed { .. }) => Err(reason),
        _ if gives_less => Ok(FolderForShare::AsGiven {
            refusal: (keying_incident_code(&reason).is_some()
                || reason.is_transparency_violation())
            .then_some(reason),
        }),
        _ if may_get_key_later(&reason) => Err(SyncError::FolderKeyNotRenewed {
            container_id: container_id.to_owned(),
            reason: Box::new(reason),
        }),
        // Whoever records, shows or answers it has to see it as it is.
        _ => Err(reason),
    }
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
    /// `user` than this one. That copy may be unverified. It is shared as it is if it names
    /// none, and also if the folder got no key but `access_level` is less than they have.
    ///
    /// # Errors
    /// Returns [`SyncError::FolderKeyNotRenewed`] if it got no key now but may get one later,
    /// and otherwise the reason why it got none.
    pub fn folder_for_share(
        &mut self,
        container_id: &str,
        projection: &Value,
        user: &UserEncryptionTarget,
        access_level: &str,
        now_iso: &str,
    ) -> Result<FolderForShare, SyncError> {
        if !leaf_names_older_key(projection, user) {
            return Ok(FolderForShare::AsGiven { refusal: None });
        }
        let org_id = projection_org_id(projection).map(str::to_owned);
        self.renewed_for(org_id.as_deref(), container_id, user, now_iso)
            .map(FolderForShare::Renewed)
            .or_else(|reason| {
                let leaf = path_states(projection).last();
                let gives_less =
                    leaf.is_some_and(|state| lowers_access(state, &user.user_id, access_level));
                without_a_key(container_id, gives_less, reason)
            })
    }

    /// Reads the devices and the newest key of a user inside `organization_id`.
    ///
    /// # Errors
    /// Returns the error of the read, also if this device has verified a newer state.
    pub(in crate::sync) fn read_person_in(
        &mut self,
        organization_id: Option<&str>,
        user_id: &str,
        now_iso: &str,
    ) -> Result<(), SyncError> {
        let behind = SyncError::RecipientBehind(Recipient::User(user_id.to_owned()));
        let now_ms = self.client.answered_at_ms();
        let asked = &self.exec.asked_people;
        let question = asked.question(
            organization_id.unwrap_or_default().to_owned(),
            user_id.to_owned(),
            None,
            now_ms,
        );
        let _ = self.refresh_named_by_in(
            organization_id,
            &behind,
            &mut RecipientReads::default(),
            now_iso,
        )?;
        self.exec.note_answer(question);
        Ok(())
    }

    /// The verified folder once it names this key of `user`, or a newer one. After a
    /// conflict it is read and asked for again, once.
    fn renewed_for(
        &mut self,
        organization_id: Option<&str>,
        container_id: &str,
        user: &UserEncryptionTarget,
        now_iso: &str,
    ) -> Result<Value, SyncError> {
        let held = self
            .exec
            .user_target_for_org(organization_id, &user.user_id);
        if held.is_none_or(|held| held.user_key_epoch < user.user_key_epoch) {
            self.read_person_in(organization_id, &user.user_id, now_iso)?;
        }
        let wanted = AskedPeopleEvent::Wanted {
            organization_id: organization_id.unwrap_or_default().to_owned(),
            user_id: user.user_id.clone(),
        };
        self.exec.change_asked_people(wanted);
        let mut is_last = false;
        loop {
            // The user asks for this one, whatever became of it before.
            self.exec.kept_folder_keys.forget(container_id);
            let mut step = RepairDocumentAncestorsStep::of_unread_folder(container_id.to_owned())
                .skip_recite_subtree(container_id.to_owned());
            let folder = self.run_repair_step(&mut step, now_iso)?;
            if !leaf_names_older_key(&folder, user) {
                return Ok(folder);
            }
            let refusal = step.refusal.unwrap_or_else(|| {
                let container_id = container_id.to_owned();
                SyncError::ContainerKekRepairRequired { container_id }
            });
            let is_conflict = refusal.is_http_status(409);
            if is_last || !is_conflict {
                return Err(refusal);
            }
            // Somebody else in the folder may have replaced their key as well.
            let _ = self.read_again(OutdatedRecipients::people_of(&folder), now_iso)?;
            is_last = true;
        }
    }
}

#[cfg(test)]
#[path = "folder_key_share_reason_tests.rs"]
mod reason_tests;
