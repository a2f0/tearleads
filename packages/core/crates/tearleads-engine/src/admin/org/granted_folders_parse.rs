//! Wire-JSON and authored-request boundary parsers for [`super`].

use serde_json::{Map, Value};

/// Unverified server-returned container projection passed to ancestor-deletion
/// checks in [`super::query_folders_to_rewrite`].
#[derive(Debug, Clone, Copy)]
#[repr(transparent)]
pub(super) struct UnverifiedContainerProjectionWire<'a>(&'a Value);

impl<'a> UnverifiedContainerProjectionWire<'a> {
    /// Wraps an unverified server container projection JSON payload.
    #[must_use]
    pub(super) const fn from_wire(projection: &'a Value) -> Self {
        Self(projection)
    }

    /// Container IDs along the unverified projection's `path` array.
    pub(super) fn path_container_ids(self) -> impl Iterator<Item = &'a str> {
        let path = self.0.get("path").and_then(Value::as_array);
        path.into_iter()
            .flatten()
            .filter_map(|level| level.pointer("/state/containerId").and_then(Value::as_str))
    }
}

/// Borrowed locally-authored compound group mutation request whose commit
/// succeeded, used to record folders omitted from a group key rotation.
#[derive(Debug, Clone, Copy)]
#[repr(transparent)]
pub struct CommittedGroupMutationRequestRef<'a>(&'a Value);

impl<'a> CommittedGroupMutationRequestRef<'a> {
    /// Wraps a locally-authored compound group mutation request JSON payload.
    #[must_use]
    pub const fn from_request(request: &'a Value) -> Self {
        Self(request)
    }

    /// Yields any authored `memberPolicy` and `groupPolicy` sections present in the request.
    pub(super) fn policies(self) -> impl Iterator<Item = AuthoredGroupPolicyChangeRef<'a>> {
        ["memberPolicy", "groupPolicy"]
            .into_iter()
            .filter_map(move |name| {
                self.0
                    .get(name)
                    .and_then(Value::as_object)
                    .map(AuthoredGroupPolicyChangeRef)
            })
    }
}

/// Borrowed `memberPolicy` or `groupPolicy` object inside a committed compound request.
#[derive(Debug, Clone, Copy)]
#[repr(transparent)]
pub(super) struct AuthoredGroupPolicyChangeRef<'a>(&'a Map<String, Value>);

impl<'a> AuthoredGroupPolicyChangeRef<'a> {
    fn state(self) -> Option<&'a Map<String, Value>> {
        self.0.get("state").and_then(Value::as_object)
    }

    /// `(principalId, version)` from the policy's `state` object, if present.
    pub(super) fn principal_id_and_version(self) -> Option<(&'a str, u64)> {
        let state = self.state()?;
        state
            .get("principalId")
            .and_then(Value::as_str)
            .zip(state.get("version").and_then(Value::as_u64))
    }

    /// `keyEpoch` from the policy's `state` object, if present.
    pub(super) fn key_epoch(self) -> Option<u64> {
        self.state()?.get("keyEpoch").and_then(Value::as_u64)
    }

    /// Granted container IDs not rewritten by `containerMutations` in this policy change.
    #[must_use]
    pub(super) fn left_out_container_ids(self) -> Vec<&'a str> {
        let rewritten = ids_in(self.0, "containerMutations", "/event/objectId");
        let mut left_out = ids_in(self.0, "grants", "/containerId");
        left_out.retain(|id| !rewritten.contains(id));
        left_out
    }
}

fn ids_in<'a>(policy: &'a Map<String, Value>, list: &str, id: &str) -> Vec<&'a str> {
    let entries = policy.get(list).and_then(Value::as_array);
    let ids = entries.into_iter().flatten().map(|entry| entry.pointer(id));
    ids.filter_map(|id| id?.as_str()).collect()
}

#[cfg(test)]
#[path = "granted_folders_parse_tests.rs"]
mod tests;
