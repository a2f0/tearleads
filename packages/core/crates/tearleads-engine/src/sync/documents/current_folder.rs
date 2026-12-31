//! Changes a folder that is read for the change, not one that somebody has read before.

use serde_json::Value;
use tearleads_client::ports::{BulkCryptoPort, ClockPort, HttpPort, RngPort, StoragePort};
use tearleads_core::canonical::StringSet;

use crate::sync::SyncError;
use crate::sync::documents::document_access_parse::folder_direct_grant_access;
use crate::sync::mutations::{
    CODE_CONTAINER_DESCENDANT_REKEYS_REQUIRED, CODE_CONTAINER_MANIFEST_ALREADY_EXISTS,
    CODE_CONTAINER_MUTATION_STATE_STALE, UserEncryptionTarget,
};
use crate::sync::runner::executor::projection_org_id;
use crate::sync::runner::executor_trust::fetch_and_verify_container_projection;
use crate::sync::steps::repair::step_recipient_refresh::MutationPorts;
use crate::sync::transport::verified_read::as_contradiction;
use crate::sync::trust::recipient_checkpoints::RecipientCheckpoints;
use crate::sync::trust::vouched_users::of_devices;

/// Verified document access, keying, and attachment details for Get Info.
#[path = "document_access.rs"]
pub mod document_access;

/// Who can open a folder, for a page that shows it.
#[path = "folder_access.rs"]
pub mod folder_access;

/// How often a folder is read again because somebody else changed it in the meantime.
const MAX_CONFLICTS: u8 = 3;

/// Whether the server refused a change, and made none, because the folder is another one by
/// now than the change was signed for. A revoke brings the keys for the folders below that the
/// server asks for. If it asks again, those have changed in between.
#[must_use]
pub fn is_overtaken(err: &SyncError) -> bool {
    [
        CODE_CONTAINER_MUTATION_STATE_STALE,
        CODE_CONTAINER_MANIFEST_ALREADY_EXISTS,
        CODE_CONTAINER_DESCENDANT_REKEYS_REQUIRED,
    ]
    .iter()
    .any(|code| err.is_conflict_with_code(code))
        || crate::sync::mutations::is_stage_overtaken_conflict(err)
}

/// Verified container projection returned by [`MutationPorts::current_folder`].
///
/// The inner [`Value`] is private to this module so callers cannot wrap
/// unverified JSON as a current folder projection.
#[derive(Debug, Clone)]
#[repr(transparent)]
pub struct VerifiedFolderProjection(Value);

impl VerifiedFolderProjection {
    /// Returns the underlying verified projection JSON for mutation builders.
    #[must_use]
    pub const fn as_value(&self) -> &Value {
        &self.0
    }

    /// Consumes the wrapper and returns the underlying verified projection JSON.
    #[must_use]
    pub fn into_value(self) -> Value {
        self.0
    }

    /// The access that a user or a group has to this verified folder by name.
    /// They may have some through another group or a folder above as well,
    /// which does not count here.
    #[must_use]
    pub fn access_by_name(&self, subject_type: &str, subject_id: &str) -> Option<&str> {
        folder_direct_grant_access(&self.0, subject_type, subject_id)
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
    /// The folder `container_id` as the server has it now, verified with its signers and
    /// groups. This asks the server each time.
    ///
    /// # Errors
    /// Returns the error of the read.
    pub fn current_folder(
        &mut self,
        container_id: &str,
        now_iso: &str,
    ) -> Result<VerifiedFolderProjection, SyncError> {
        fetch_and_verify_container_projection(
            self.exec,
            self.storage,
            self.client,
            self.held,
            container_id,
            now_iso,
        )
        .map(VerifiedFolderProjection)
    }

    /// Runs `change` with the folder `container_id` as the server has it now, verified with
    /// its signers and groups. Reads it anew and runs `change` again if somebody else was
    /// faster, or if a person or group in it is out of date.
    ///
    /// # Errors
    /// Returns the error of the read, or of the last `change`.
    pub fn change_current_folder<T>(
        &mut self,
        container_id: &str,
        now_iso: &str,
        mut change: impl FnMut(&mut Self, &VerifiedFolderProjection) -> Result<T, SyncError>,
    ) -> Result<T, SyncError> {
        let mut output: Option<T> = None;
        self.change_current_folder_loop(container_id, now_iso, &mut |ports, folder| {
            output = Some(change(ports, folder)?);
            Ok(())
        })?;
        output.ok_or_else(|| SyncError::protocol("folder change loop exited without output"))
    }

    #[inline(never)]
    fn change_current_folder_loop(
        &mut self,
        container_id: &str,
        now_iso: &str,
        change: &mut dyn FnMut(&mut Self, &VerifiedFolderProjection) -> Result<(), SyncError>,
    ) -> Result<(), SyncError> {
        let mut conflicts = 0;
        loop {
            let mut reads =
                crate::sync::steps::repair::step_recipient_refresh::RecipientReads::default();
            let done = loop {
                let folder = match self.current_folder(container_id, now_iso) {
                    Ok(folder) => folder,
                    Err(err) => break Err(err),
                };
                let org_id = projection_org_id(folder.as_value()).map(str::to_owned);
                match change(self, &folder) {
                    Ok(()) => break Ok(()),
                    Err(err) => {
                        if !self.refresh_named_by_in(
                            org_id.as_deref(),
                            &err,
                            &mut reads,
                            now_iso,
                        )? {
                            break Err(err);
                        }
                    }
                }
            };
            match done {
                Err(err) if conflicts < MAX_CONFLICTS && is_overtaken(&err) => conflicts += 1,
                done => return done,
            }
        }
    }

    /// Those of `people` in `organization_id` of whom this session holds no key,
    /// or an older one than this device has verified.
    ///
    /// # Errors
    /// Returns [`SyncError`] if storage cannot be read.
    pub fn people_without_key_in(
        &mut self,
        organization_id: Option<&str>,
        people: &StringSet,
    ) -> Result<Vec<String>, SyncError> {
        let checkpoints = RecipientCheckpoints::load(self.storage)?;
        let has_key = |id: &str| {
            let key = self.exec.user_target_for_org(organization_id, id);
            key.is_some_and(|key| checkpoints.check_target(key).is_ok())
        };
        Ok(Vec::from_iter(
            people.iter().filter(|id| !has_key(id)).cloned(),
        ))
    }

    /// The key of a person as the server has it now, checked against what this device knows of
    /// their devices. A refusal says whose devices it is about.
    ///
    /// # Errors
    /// Returns the error of the read, or [`SyncError::Protocol`] if they have no key.
    pub fn newest_key_of(
        &mut self,
        user_id: &str,
        now_iso: &str,
    ) -> Result<UserEncryptionTarget, SyncError> {
        let org = self.exec.author().organization_id.clone();
        self.newest_key_of_in(Some(&org), user_id, now_iso)
    }

    /// Like [`Self::newest_key_of`], scoped to `organization_id`.
    ///
    /// # Errors
    /// As for [`Self::newest_key_of`].
    pub fn newest_key_of_in(
        &mut self,
        organization_id: Option<&str>,
        user_id: &str,
        now_iso: &str,
    ) -> Result<UserEncryptionTarget, SyncError> {
        self.read_person_in(organization_id, user_id, now_iso)
            .map_err(|err| of_devices(user_id, as_contradiction(err)))?;
        let held = self
            .exec
            .user_target_for_org(organization_id, user_id)
            .cloned();
        held.ok_or_else(|| SyncError::Protocol(format!("no key of user '{user_id}' is known")))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The server has made no change in these cases, and makes it for the folder as it is now.
    #[test]
    fn a_change_starts_over_once_its_folder_is_another_one() {
        for (status, code, starts_over) in [
            (409, "container_mutation_state_stale", true),
            (409, "container_manifest_already_exists", true),
            (409, "container_descendant_rekeys_required", true),
            (409, "container_path_too_deep", false),
            (403, "container_mutation_state_stale", false),
        ] {
            let refusal =
                SyncError::http_status(status, Some(code.to_owned()), String::new(), None, None);
            assert_eq!(is_overtaken(&refusal), starts_over, "{status} {code}");
        }
    }
}
