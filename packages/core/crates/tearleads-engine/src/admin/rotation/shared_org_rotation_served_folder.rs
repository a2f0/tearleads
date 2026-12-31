//! Verified direct-share folder projection wrapper for [`super::shared_org_rotation_direct`].

use serde_json::Value;
use tearleads_client::ports::StoragePort;

#[path = "../org/served_folder_parse.rs"]
mod parse;

use self::parse::RekeyedFolderProjectionRef;
pub(super) use self::parse::UnverifiedServedFolderWire;
use super::member_key_look::WrappedMember;
use crate::sync::SyncError;
use crate::sync::mutations::{
    ContainerMutationContext, ContainerProjectionWire, RotatedContainerResult,
};

/// Container projection that has passed organization scope validation and
/// [`ContainerMutationContext::accept`], preventing unverified server answers
/// from reaching direct-share renewal.
#[derive(Debug, Clone)]
#[repr(transparent)]
pub(super) struct VerifiedFolderProjection(Value);

impl VerifiedFolderProjection {
    /// Checks organization scope and verifies `projection` against `ctx` before
    /// returning a [`VerifiedFolderProjection`], returning the original
    /// `projection` alongside the error on failure so error-path diagnostics
    /// avoid extra work on the success path.
    pub(super) fn verify<S: StoragePort + ?Sized>(
        storage: &mut S,
        ctx: &ContainerMutationContext<'_>,
        projection: Value,
    ) -> Result<Self, (Value, SyncError)> {
        if let Err(err) = UnverifiedServedFolderWire::from_wire(&projection)
            .check_organization(&ctx.author.organization_id)
            .and_then(|()| ctx.accept(storage, ContainerProjectionWire::from_wire(&projection)))
        {
            return Err((projection, err));
        }
        Ok(Self(projection))
    }

    pub(super) const fn as_value(&self) -> &Value {
        &self.0
    }

    pub(super) const fn as_wire(&self) -> ContainerProjectionWire<'_> {
        ContainerProjectionWire::from_wire(&self.0)
    }

    /// Whom the key of the verified folder is wrapped for by name, and for which key.
    pub(super) fn wrapped_people(&self) -> Result<Vec<WrappedMember>, SyncError> {
        RekeyedFolderProjectionRef::from_verified(&self.0).wrapped_people()
    }

    /// User IDs named in this verified folder's direct-share heads.
    pub(super) fn named_people(&self) -> Vec<String> {
        RekeyedFolderProjectionRef::from_verified(&self.0).named_people()
    }

    pub(super) fn folders_above(&self) -> Vec<String> {
        RekeyedFolderProjectionRef::from_verified(&self.0).folders_above()
    }

    /// The folders above `self` that have changed in `after`, a verified rekey of the same folder.
    pub(super) fn changed_above(&self, after: &RotatedContainerResult) -> Vec<String> {
        self.changed_above_ref(RekeyedFolderProjectionRef::from_verified(
            &after.writer_projection,
        ))
    }

    fn changed_above_ref(&self, after: RekeyedFolderProjectionRef<'_>) -> Vec<String> {
        RekeyedFolderProjectionRef::from_verified(&self.0).changed_above(after)
    }
}

/// The people that an unverified server `projection` names, if it can be read.
/// Used only to record candidate recipients when verification fails.
pub(super) fn unverified_named_people(projection: UnverifiedServedFolderWire<'_>) -> Vec<String> {
    projection.named_people()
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
        let before = VerifiedFolderProjection(folder(["a", "b", "c"]));
        let after_leaf = folder(["a", "b", "d"]);
        let after_mid = folder(["a", "e", "d"]);
        let after_both = folder(["f", "e", "d"]);
        assert_eq!(
            before.changed_above_ref(RekeyedFolderProjectionRef::from_verified(&after_leaf)),
            [""; 0]
        );
        assert_eq!(
            before.changed_above_ref(RekeyedFolderProjectionRef::from_verified(&after_mid)),
            ["folder-1"]
        );
        let both = before.changed_above_ref(RekeyedFolderProjectionRef::from_verified(&after_both));
        assert_eq!(both, ["folder-0", "folder-1"]);
        assert_eq!(before.folders_above(), ["folder-0", "folder-1"]);
    }
}
