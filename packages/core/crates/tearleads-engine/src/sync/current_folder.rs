//! Changes a folder that is read for the change, not one that somebody has read before.

use serde_json::Value;
use tearleads_client::ports::{BulkCryptoPort, ClockPort, HttpPort, RngPort, StoragePort};
use tearleads_core::canonical::StringSet;

use super::SyncError;
use super::executor_trust::fetch_and_verify_container_projection;
use super::mutations::stale_levels::path_states;
use super::mutations::{
    CODE_CONTAINER_MANIFEST_ALREADY_EXISTS, CODE_CONTAINER_MUTATION_STATE_STALE,
    UserEncryptionTarget,
};
use super::step_recipient_refresh::MutationPorts;

/// How often a folder is read again because somebody else changed it in the meantime.
const MAX_CONFLICTS: u8 = 3;

/// Whether the server refused a change, and made none, because the folder is another one by
/// now than the change was signed for.
fn is_overtaken(err: &SyncError) -> bool {
    [
        CODE_CONTAINER_MUTATION_STATE_STALE,
        CODE_CONTAINER_MANIFEST_ALREADY_EXISTS,
    ]
    .iter()
    .any(|code| err.is_conflict_with_code(code))
}

/// The access that `user_id` has to the verified folder of `projection` by name. They may
/// have some through a group or a folder above as well, which does not count here.
#[must_use]
pub fn access_by_name<'p>(projection: &'p Value, user_id: &str) -> Option<&'p str> {
    let folder = path_states(projection).last()?;
    let mut grants = folder.get("directGrants")?.as_array()?.iter();
    grants.find_map(|grant| {
        let field = |name| grant.get(name).and_then(Value::as_str);
        let is_theirs = field("subjectType") == Some("user") && field("subjectId") == Some(user_id);
        is_theirs.then(|| field("accessLevel"))?
    })
}

impl<S, H, K, C, R> MutationPorts<'_, '_, S, H, K, C, R>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
    C: BulkCryptoPort + ?Sized,
    R: RngPort + ?Sized,
{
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
        mut change: impl FnMut(&mut Self, &Value) -> Result<T, SyncError>,
    ) -> Result<T, SyncError> {
        let mut conflicts = 0;
        loop {
            let done = self.retry_with_current(now_iso, |ports| {
                let folder = ports.read_anew(container_id, now_iso)?;
                change(ports, &folder)
            });
            match done {
                Err(err) if conflicts < MAX_CONFLICTS && is_overtaken(&err) => conflicts += 1,
                done => return done,
            }
        }
    }

    /// The key of a person as the server has it now, checked against what this device knows of
    /// their devices.
    ///
    /// # Errors
    /// Returns the error of the read, or [`SyncError::Protocol`] if they have no key.
    pub fn newest_key_of(
        &mut self,
        user_id: &str,
        now_iso: &str,
    ) -> Result<UserEncryptionTarget, SyncError> {
        self.read_person(user_id, now_iso)?;
        let held = self.exec.user_targets().get(user_id).cloned();
        held.ok_or_else(|| SyncError::protocol(format!("no key of user '{user_id}' is known")))
    }

    fn read_anew(&mut self, container_id: &str, now_iso: &str) -> Result<Value, SyncError> {
        let held = StringSet::from_iter([container_id.to_owned()]);
        self.exec.evict_container_projections(&held);
        fetch_and_verify_container_projection(
            self.exec,
            self.storage,
            self.client,
            self.held,
            container_id,
            now_iso,
        )
    }
}
