//! Stored-bundle and authored-policy boundary parsers for [`super`].

use serde_json::Value;
use tearleads_client::repos::group_change_notices::GroupChangeKind;
use tearleads_client::repos::principal_policy::PrincipalPolicyBundle;

/// Borrowed `groupPolicy` section of a locally-authored compound group mutation.
#[derive(Debug, Clone, Copy)]
#[repr(transparent)]
pub(super) struct AuthoredGroupPolicyRef<'a>(&'a Value);

impl<'a> AuthoredGroupPolicyRef<'a> {
    /// Extracts the `groupPolicy` section from an authored compound mutation request.
    #[must_use]
    pub(super) fn from_compound_request(request: &'a Value) -> Self {
        Self(request.get("groupPolicy").unwrap_or(&Value::Null))
    }

    /// The `state.prevStateHash` string, if present.
    #[must_use]
    pub(super) fn prev_state_hash(self) -> Option<&'a str> {
        self.0
            .pointer("/state/prevStateHash")
            .and_then(Value::as_str)
    }
}

/// Stored group policy bundle loaded from local SQLite, matching the predecessor
/// of an unmade compound group mutation.
#[derive(Debug, Clone)]
#[repr(transparent)]
pub(super) struct StoredGroupPolicyBundle(Value);

impl StoredGroupPolicyBundle {
    /// Finds the stored state entry in `held` whose `state.stateHash` equals
    /// `wanted_state_hash`.
    #[must_use]
    pub(super) fn find_predecessor(
        held: &PrincipalPolicyBundle,
        wanted_state_hash: Option<&str>,
    ) -> Option<Self> {
        let wanted = wanted_state_hash?;
        let parse = |json: &str| serde_json::from_str::<Value>(json).unwrap_or(Value::Null);
        let current = crate::json_obj! {
            "state": parse(&held.current_state_json),
            "projection": parse(&held.current_projection_json),
            "grants": parse(&held.current_grants_json),
        };
        let mut states = match parse(&held.previous_states_json) {
            Value::Array(states) => states,
            _ => Vec::new(),
        };
        states.push(current);
        states
            .into_iter()
            .find(|entry| entry.pointer("/state/stateHash").and_then(Value::as_str) == Some(wanted))
            .map(Self)
    }

    /// Classifies what `next` changes relative to `self`, or returns `None` if
    /// `next` only rotates the group's key without changing members or grants.
    #[must_use]
    pub(super) fn changed_to<'a>(
        &'a self,
        next: AuthoredGroupPolicyRef<'a>,
    ) -> Option<(GroupChangeKind, &'a str)> {
        let before = &self.0;
        let next = next.0;
        let user: &[&str] = &["userId"];
        let folder: &[&str] = &["containerId"];
        let access: &[&str] = &["containerId", "accessLevel"];
        [
            (GroupChangeKind::AddPerson, next, before, "projection", user),
            (
                GroupChangeKind::RemovePerson,
                before,
                next,
                "projection",
                user,
            ),
            (GroupChangeKind::ShareFolder, next, before, "grants", access),
            (GroupChangeKind::TakeFolder, before, next, "grants", folder),
        ]
        .into_iter()
        .find_map(|(kind, of, without, list, fields)| {
            Some((kind, only_in(of, without, list, fields)?))
        })
    }
}

/// The first of `fields` of the first entry in the `list` of `of` that `without` has no
/// entry like, by all of `fields`.
fn only_in<'a>(of: &'a Value, without: &Value, list: &str, fields: &[&str]) -> Option<&'a str> {
    let others = without.get(list).and_then(Value::as_array);
    let entries = of.get(list)?.as_array()?;
    let entry = entries.iter().find(|entry| {
        !others.into_iter().flatten().any(|other| {
            fields
                .iter()
                .all(|field| other.get(field) == entry.get(field))
        })
    })?;
    entry.get(fields.first()?)?.as_str()
}

#[cfg(test)]
#[path = "policy_settlement_parse_tests.rs"]
mod tests;
