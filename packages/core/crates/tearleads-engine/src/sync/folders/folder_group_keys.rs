//! Whether a folder still has a key for the groups it is shared with as they are now.
//!
//! A group gets a new key when someone leaves it, and so does every folder that it
//! can open. Whoever left keeps the earlier keys. A server that answers with the
//! folder from before that would have this device seal new content for them.

use tearleads_core::canonical::StringMap;

use crate::sync::folders::folder_key_parse::CitedGroupKeyRef;
pub(crate) use crate::sync::folders::folder_key_parse::groups_with_a_newer_key_in_state;
use crate::sync::mutations::GroupPrincipalPolicyRef;

/// The groups of a folder whose key is not the one this device knows.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub(crate) struct NewerGroupKeys<'a> {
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
    pub(crate) const fn is_current(&self) -> bool {
        self.outdated.is_empty() && self.unread.is_empty()
    }
}

/// Streaming comparator for group keys cited by a verified folder leaf state
/// against the newest group states known to this device (`groups`).
///
/// A group's version may be newer: nobody leaves a group without a new key, so
/// only the key epoch counts. Users are not compared, as nothing may be refused
/// over them: see [`crate::sync::trust::people_with_newer_keys`].
pub(crate) struct FolderGroupKeyChecker<'a, 'g> {
    groups: &'g StringMap<GroupPrincipalPolicyRef>,
    found: NewerGroupKeys<'a>,
}

impl<'a, 'g> FolderGroupKeyChecker<'a, 'g> {
    #[must_use]
    pub(crate) fn new(groups: &'g StringMap<GroupPrincipalPolicyRef>) -> Self {
        Self {
            groups,
            found: NewerGroupKeys::default(),
        }
    }

    pub(crate) fn check(&mut self, head: CitedGroupKeyRef<'a>) {
        match self.groups.get(head.principal_id) {
            Some(group) if head.key_epoch < group.key_epoch => {
                self.found.outdated.push(head.principal_id);
            }
            Some(group) if head.key_epoch == group.key_epoch => {}
            _ => self.found.unread.push(head.principal_id),
        }
    }

    #[must_use]
    pub(crate) fn finish(self) -> NewerGroupKeys<'a> {
        self.found
    }
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]
mod tests {
    use serde_json::{Value, json};

    use super::*;
    use crate::sync::SyncError;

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
                member_identities: tearleads_core::canonical::StringMap::new(),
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
            let found = groups_with_a_newer_key_in_state(&leaf, &groups).unwrap();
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
            let found = groups_with_a_newer_key_in_state(&leaf, &groups).unwrap();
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
            let refused = groups_with_a_newer_key_in_state(&leaf, &groups);
            assert!(matches!(refused, Err(SyncError::Protocol(_))));
        }
    }
}
