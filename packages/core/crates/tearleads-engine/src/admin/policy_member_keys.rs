//! Which members of a group have a newer key than the one its key is wrapped for.

use tearleads_core::hash::sha256_bytes;

use super::policy_types::{CurrentPrincipalPolicySnapshot, MemberEncryptionTarget};
use crate::sync::recipient_checkpoints::RecipientCheckpoints;
use crate::sync::{SyncError, hex_lower};

/// The members of `group` whose own key has changed since the group's key was
/// wrapped for them. Removing a device changes it, and the removed device can open
/// the group's key until the group gets a new one. For an organization's directory
/// the members are its admins.
///
/// `targets` are the members' keys that the caller has read. A member without one
/// is compared by the devices that the group's key was wrapped for.
///
/// # Errors
/// Returns [`SyncError::RecipientBehind`] for a member whose devices this device has
/// followed further than that. Their key has to be read again to tell.
pub(crate) fn members_with_an_older_key<'a>(
    group: &'a CurrentPrincipalPolicySnapshot,
    targets: &[MemberEncryptionTarget],
    checkpoints: &RecipientCheckpoints,
) -> Result<Vec<&'a str>, SyncError> {
    let mut outdated = Vec::new();
    for envelope in &group.member_envelopes {
        let target = targets.iter().find(|t| t.user_id == envelope.user_id);
        let devices = target.map_or(&envelope.user_device_state_hash, |t| {
            &t.user_device_state_hash
        });
        checkpoints.check_user(&envelope.user_id, devices)?;
        if target.is_some_and(|t| {
            t.user_key_epoch != envelope.user_key_epoch
                || hex_lower(&sha256_bytes(&t.public_key)) != envelope.member_key_fingerprint
        }) {
            outdated.push(envelope.user_id.as_str());
        }
    }
    Ok(outdated)
}
