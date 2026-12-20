//! Whether a folder still has a key for the groups it is shared with as they are now.
//!
//! A group gets a new key when someone leaves it, and so does every folder that it
//! can open. Whoever left keeps the earlier keys. A server that answers with the
//! folder from before that would have this device seal new content for them.

use serde_json::Value;
use tearleads_core::canonical::StringMap;

use super::SyncError;
use super::mutations::GroupPrincipalPolicyRef;

/// The groups of a folder whose key is not the one this device knows.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct NewerGroupKeys<'a> {
    /// Groups with a newer key than the folder has been given. Nothing new may be
    /// sealed or shared under the folder's key.
    pub outdated: Vec<&'a str>,
    /// Groups to read again before anything can be said of the folder: those this
    /// device does not know, and those with a newer key in the folder than here.
    pub unread: Vec<&'a str>,
}

impl NewerGroupKeys<'_> {
    /// Whether the folder has the current key of every group.
    #[must_use]
    pub const fn is_current(&self) -> bool {
        self.outdated.is_empty() && self.unread.is_empty()
    }
}

/// Compares the group keys that a folder was wrapped for with those in `groups`.
///
/// `leaf` is the last state in the `path` of a folder that has been verified, not
/// one of its earlier states. `groups` holds the newest state that this device has
/// verified of each group. A group's version may be newer: nobody leaves a group
/// without a new key, so only the key epoch counts. Users are not compared.
///
/// # Errors
/// Returns [`SyncError::Protocol`] if `leaf` does not say which groups it cites.
pub fn groups_with_a_newer_key<'a>(
    leaf: &'a Value,
    groups: &StringMap<GroupPrincipalPolicyRef>,
) -> Result<NewerGroupKeys<'a>, SyncError> {
    let invalid = || SyncError::protocol("folder state does not name the groups it cites");
    let cited = leaf.get("referencedPrincipalHeads");
    let mut found = NewerGroupKeys::default();
    for head in cited.and_then(Value::as_array).ok_or_else(invalid)? {
        let id = head.get("principalId").and_then(Value::as_str);
        let key_epoch = head.get("keyEpoch").and_then(Value::as_u64);
        let (Some(id), Some(key_epoch)) = (id, key_epoch) else {
            return Err(invalid());
        };
        match groups.get(id) {
            Some(group) if key_epoch < group.key_epoch => found.outdated.push(id),
            Some(group) if key_epoch == group.key_epoch => {}
            _ => found.unread.push(id),
        }
    }
    Ok(found)
}

/// Whether the last folder on the path of `projection` lacks the newer key of a group.
///
/// Such a folder needs a new key before a grant in it is written again. The grant cites
/// the group as it is now, after which the old key would pass for the current one.
///
/// # Errors
/// Returns the errors of [`groups_with_a_newer_key`].
pub fn lacks_a_newer_group_key(
    projection: &Value,
    groups: &StringMap<GroupPrincipalPolicyRef>,
) -> Result<bool, SyncError> {
    let path = projection.get("path").and_then(Value::as_array);
    let leaf = path.and_then(|path| path.last()?.get("state"));
    let keys = groups_with_a_newer_key(leaf.unwrap_or(&Value::Null), groups)?;
    Ok(!keys.outdated.is_empty())
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]
mod tests {
    use serde_json::json;

    use super::*;

    fn known(groups: &[(&str, u64)]) -> StringMap<GroupPrincipalPolicyRef> {
        StringMap::from_pairs(groups.iter().map(|&(id, key_epoch)| {
            let group = GroupPrincipalPolicyRef {
                principal_id: id.to_owned(),
                version: 9,
                key_epoch,
                state_hash: "a".repeat(64),
                key_fingerprint: "b".repeat(64),
                encapsulation_public_key_b64: String::new(),
                member_user_ids: Vec::new(),
                historical_heads: Vec::new(),
            };
            (id.to_owned(), group)
        }))
    }

    fn folder(groups: &[(&str, u64)]) -> Value {
        let heads = groups.iter().map(
            |(id, key_epoch)| json!({ "principalId": id, "keyEpoch": key_epoch, "version": 1 }),
        );
        json!({ "referencedPrincipalHeads": heads.collect::<Vec<_>>() })
    }

    #[test]
    fn a_folder_is_current_only_if_every_group_has_the_key_it_cites() {
        let groups = known(&[("admins", 2), ("members", 3)]);
        for (cited, outdated) in [
            (&[("admins", 2), ("members", 3)][..], &[][..]),
            (&[("admins", 2), ("members", 2)], &["members"]),
            (&[("admins", 1), ("members", 3)], &["admins"]),
            (&[("admins", 1), ("members", 1)], &["admins", "members"]),
            (&[], &[]),
        ] {
            let leaf = folder(cited);
            let found = groups_with_a_newer_key(&leaf, &groups).unwrap();
            assert_eq!(found.outdated, outdated, "{cited:?}");
            assert_eq!(found.unread, [""; 0], "{cited:?}");
            assert_eq!(found.is_current(), outdated.is_empty(), "{cited:?}");
        }
    }

    #[test]
    fn a_group_this_device_has_to_read_again_does_not_count_as_current() {
        let groups = known(&[("admins", 2)]);
        for cited in [("admins", 3), ("members", 1)] {
            let leaf = folder(&[cited]);
            let found = groups_with_a_newer_key(&leaf, &groups).unwrap();
            assert_eq!(found.unread, [cited.0]);
            assert_eq!(found.outdated, [""; 0]);
            assert!(!found.is_current());
        }
    }

    #[test]
    fn a_folder_that_does_not_say_which_keys_it_has_is_refused() {
        let groups = known(&[("admins", 2)]);
        let no_epoch = json!({ "referencedPrincipalHeads": [{ "principalId": "admins" }] });
        for leaf in [json!({}), no_epoch] {
            let refused = groups_with_a_newer_key(&leaf, &groups);
            assert!(matches!(refused, Err(SyncError::Protocol(_))));
        }
    }
}
