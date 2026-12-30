//! Work from before the first sign-in belongs to the device's own folders. They are merged into
//! those of the account, and the work may follow without a question if only the user reads there.
//!
//! In doubt it does not follow, and waits as in `repos::typed_places`. A member list can be
//! outdated, as everywhere: whoever has joined since then reads what is sent to the group.

use serde_json::Value;
use tearleads_core::canonical::StringMap;

use crate::sync::mutations::GroupPrincipalPolicyRef;

/// The place of the folder that `projection` ends at, from the folder up. `None` if anybody but
/// `user_id` may read it, on any level. `projection` is a verified one, and `groups` are those
/// that it was verified with: this device may not have stored any yet.
pub(super) fn place_that_only_the_user_reads(
    projection: &Value,
    user_id: &str,
    groups: &StringMap<GroupPrincipalPolicyRef>,
) -> Option<String> {
    let mut place = String::new();
    for level in projection.get("path")?.as_array()?.iter().rev() {
        let id = level.pointer("/state/containerId")?.as_str()?;
        let grants = level.pointer("/state/directGrants")?.as_array()?;
        if !grants.iter().all(|it| is_only_for(it, user_id, groups)) {
            return None;
        }
        place.push_str(id);
        place.push('/');
    }
    place.push('/');
    (place.len() > 1).then_some(place)
}

/// Whether a grant names the user, or a group that nobody else is in.
fn is_only_for(grant: &Value, user_id: &str, groups: &StringMap<GroupPrincipalPolicyRef>) -> bool {
    let field = |name| grant.get(name).and_then(Value::as_str);
    let id = field("subjectId").unwrap_or_default();
    match field("subjectType") {
        Some("user") => id == user_id,
        Some("group") => groups.get(id).is_some_and(|group| {
            let members = &group.member_user_ids;
            !members.is_empty() && members.iter().all(|it| it == user_id)
        }),
        _ => false,
    }
}

#[cfg(test)]
#[path = "merged_places_tests.rs"]
mod tests;
