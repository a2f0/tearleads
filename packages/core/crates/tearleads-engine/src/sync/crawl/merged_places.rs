//! Work from before the first sign-in belongs to the device's own folders. They are merged into
//! those of the account, and the work may follow without a question if only the user reads there.
//!
//! In doubt it does not follow, and waits as in `repos::typed_places`. A member list can be
//! outdated, as everywhere: whoever has joined since then reads what is sent to the group.

use tearleads_core::canonical::StringMap;

use crate::sync::crawl::places::places_parse::{SignedFolderPath, SignedGrantRef};
use crate::sync::mutations::GroupPrincipalPolicyRef;

/// The place of the folder that `folder_path` ends at, from the folder up. `None` if anybody
/// but `user_id` may read it, on any level. `folder_path` is parsed from a verified projection,
/// and `groups` are those that it was verified with: this device may not have stored any yet.
pub(super) fn place_that_only_the_user_reads(
    folder_path: &SignedFolderPath<'_>,
    user_id: &str,
    groups: &StringMap<GroupPrincipalPolicyRef>,
) -> Option<String> {
    let mut place = String::new();
    for level in folder_path.levels.iter().rev() {
        let grants = folder_path.grants.get(level.grant_start..level.grant_end)?;
        if !grants
            .iter()
            .all(|grant| is_only_for(grant, user_id, groups))
        {
            return None;
        }
        place.push_str(level.container_id);
        place.push('/');
    }
    place.push('/');
    (place.len() > 1).then_some(place)
}

/// Whether a grant names the user, or a group that nobody else is in.
fn is_only_for(
    grant: &SignedGrantRef<'_>,
    user_id: &str,
    groups: &StringMap<GroupPrincipalPolicyRef>,
) -> bool {
    match grant.subject_type {
        "user" => !grant.subject_id.is_empty() && grant.subject_id == user_id,
        "group" => groups.get(grant.subject_id).is_some_and(|group| {
            let members = &group.member_user_ids;
            !members.is_empty() && members.iter().all(|it| it == user_id)
        }),
        _ => false,
    }
}

#[cfg(test)]
#[path = "merged_places_tests.rs"]
mod tests;
