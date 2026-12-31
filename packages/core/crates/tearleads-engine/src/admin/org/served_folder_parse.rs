//! Wire-JSON boundary parsers for served folder projections in direct-share
//! shared-organization rotation (`shared_org_rotation_served_folder`).

use serde_json::Value;
use tearleads_core::keying::{KeyingRefusal, KeyingVerificationCode};

use crate::admin::member_key_look::WrappedMember;
use crate::sync::SyncError;

/// Borrowed container projection JSON (either an unverified server answer or
/// a rekeyed writer projection) for path/recipient inspection.
#[derive(Debug, Clone, Copy)]
#[repr(transparent)]
pub(in crate::admin) struct FolderProjectionView<'a>(&'a Value);

impl<'a> FolderProjectionView<'a> {
    /// Extracts all wrapped direct-share members from the leaf state.
    pub(in crate::admin) fn wrapped_people(self) -> Result<Vec<WrappedMember>, SyncError> {
        let heads = leaf_state(self.0)
            .and_then(|state| state.get("referencedUserDeviceHeads")?.as_array())
            .ok_or_else(|| {
                SyncError::protocol("a folder does not say whose keys it is wrapped for")
            })?;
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

    /// Extracts candidate user IDs named in this folder's leaf direct-share heads.
    #[must_use]
    pub(in crate::admin) fn named_people(self) -> Vec<String> {
        self.wrapped_people()
            .unwrap_or_default()
            .into_iter()
            .map(|person| person.user_id)
            .collect()
    }

    /// Refuses a folder that is not in `organization_id`.
    pub(in crate::admin) fn check_organization(
        self,
        organization_id: &str,
    ) -> Result<(), SyncError> {
        let path = self.0.get("path").and_then(Value::as_array);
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

    /// Container IDs of all ancestor levels above the leaf.
    #[must_use]
    pub(in crate::admin) fn folders_above(self) -> Vec<String> {
        ids_of(levels_above(self.0).iter())
    }

    /// Ancestor container IDs whose `manifestHash` in `after` differs from `self`.
    #[must_use]
    pub(in crate::admin) fn changed_above(self, after: Self) -> Vec<String> {
        let known = levels_above(self.0);
        let is_known = |level: &Value| {
            let hash = level.get("manifestHash");
            known.iter().any(|old| old.get("manifestHash") == hash)
        };
        ids_of(
            levels_above(after.0)
                .iter()
                .filter(|level| !is_known(level)),
        )
    }

    /// Wraps a container projection JSON value for path/recipient inspection.
    #[must_use]
    pub(in crate::admin) const fn from_projection(projection: &'a Value) -> Self {
        Self(projection)
    }
}

fn leaf_state(projection: &Value) -> Option<&Value> {
    projection.get("path")?.as_array()?.last()?.get("state")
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
