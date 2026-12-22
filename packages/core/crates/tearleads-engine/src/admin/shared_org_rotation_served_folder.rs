//! What [`super::shared_org_rotation_direct`] reads from a folder that the server shows.

use serde_json::Value;

use tearleads_core::keying::{KeyingRefusal, KeyingVerificationCode};

use super::member_key_look::WrappedMember;
use crate::sync::SyncError;

fn leaf_state(projection: &Value) -> Option<&Value> {
    projection.get("path")?.as_array()?.last()?.get("state")
}

/// Whom the key of the verified folder is wrapped for by name, and for which key.
pub(super) fn wrapped_people(projection: &Value) -> Result<Vec<WrappedMember>, SyncError> {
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

/// The people that `projection` names, if it can be read. Nothing may have verified it.
pub(super) fn named_people(projection: &Value) -> Vec<String> {
    let people = wrapped_people(projection).unwrap_or_default();
    people.into_iter().map(|person| person.user_id).collect()
}

/// Refuses a folder that is not in the organization whose directory lists it. An honest
/// server lists none, and nothing else may be learned from such a folder.
pub(super) fn check_organization(
    projection: &Value,
    organization_id: &str,
) -> Result<(), SyncError> {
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

fn levels_above(folder: &Value) -> &[Value] {
    let path = folder.get("path").and_then(Value::as_array);
    path.and_then(|levels| levels.split_last())
        .map_or(&[], |(_, above)| above)
}

fn ids_of<'a>(levels: impl Iterator<Item = &'a Value>) -> Vec<String> {
    levels
        .filter_map(|level| level.pointer("/state/containerId")?.as_str())
        .map(str::to_owned)
        .collect()
}

pub(super) fn folders_above(folder: &Value) -> Vec<String> {
    ids_of(levels_above(folder).iter())
}

/// The folders above `before` that have changed in `after`, a later copy of the same folder.
pub(super) fn changed_above(before: &Value, after: &Value) -> Vec<String> {
    let known = levels_above(before);
    let is_known = |level: &Value| {
        let hash = level.get("manifestHash");
        known.iter().any(|old| old.get("manifestHash") == hash)
    };
    ids_of(levels_above(after).iter().filter(|level| !is_known(level)))
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;

    #[test]
    fn only_changed_folders_above_are_named() {
        let folder = |hashes: [&str; 3]| {
            let level = |(at, hash): (usize, &&str)| json!({ "manifestHash": hash, "state": { "containerId": format!("folder-{at}") } });
            json!({ "path": hashes.iter().enumerate().map(level).collect::<Vec<_>>() })
        };
        let before = folder(["a", "b", "c"]);
        assert_eq!(changed_above(&before, &folder(["a", "b", "d"])), [""; 0]);
        assert_eq!(
            changed_above(&before, &folder(["a", "e", "d"])),
            ["folder-1"]
        );
        let both = changed_above(&before, &folder(["f", "e", "d"]));
        assert_eq!(both, ["folder-0", "folder-1"]);
        assert_eq!(folders_above(&before), ["folder-0", "folder-1"]);
    }
}
