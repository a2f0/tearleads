//! Signs a change to a folder that exists: the event, the manifest that follows
//! from it, and the plan head that both go into.

use serde_json::Value;
use tearleads_client::ports::RngPort;
use tearleads_core::canonical::StringMap;
use tearleads_core::keying::enums::ContainerAccessLevel;
use zeroize::Zeroizing;

use super::super::document_write::random_uuid_v4;
use super::super::{SyncError, validate_path_segment};
use super::author::{
    AccessEventSignInput, ContainerMutationAuthor, DerivedAccessManifestResult,
    GroupPrincipalPolicyRef, SignedAccessEventResult, derive_container_manifest_from_state,
    sign_access_event,
};
use super::plan_helpers::ProjectionLeaf;
use super::projection_verify::ContainerProjectionWire;
use super::wire_types::ContainerMutationPlanHead;
use super::wraps::assert_author_access_on_projection;

/// Refuses unless `author` has `minimum_access` to the last folder of `projection`.
pub(super) fn assert_author_access(
    projection: ContainerProjectionWire<'_>,
    author: &ContainerMutationAuthor,
    group_policies: &StringMap<GroupPrincipalPolicyRef>,
    minimum_access: ContainerAccessLevel,
) -> Result<(), SyncError> {
    let policies: Vec<GroupPrincipalPolicyRef> = group_policies.values().cloned().collect();
    assert_author_access_on_projection(
        projection,
        &author.signer_user_id,
        &author.organization_id,
        minimum_access,
        &policies,
    )
}

/// The current key of the folder in `leaf`, out of the keys that were unwrapped.
pub(super) fn current_kek<'k>(
    unwrapped: &'k StringMap<Zeroizing<[u8; 32]>>,
    leaf: &ProjectionLeaf<'_>,
) -> Result<&'k Zeroizing<[u8; 32]>, SyncError> {
    unwrapped
        .get(leaf.key_epoch_id)
        .ok_or_else(|| SyncError::ContainerKekTargetUnreachable {
            container_id: leaf.container_id.to_owned(),
        })
}

/// A change that `author` makes to the folder in `leaf`.
pub(super) struct FolderChange<'a> {
    pub(super) leaf: &'a ProjectionLeaf<'a>,
    /// The new parent, whose path the event cites too (`container.move` only).
    pub(super) destination: Option<&'a ProjectionLeaf<'a>>,
    pub(super) event_type: &'a str,
    pub(super) author: &'a ContainerMutationAuthor,
    pub(super) signed_at: &'a str,
}

/// The fields of the next manifest that a change can set. The others stay as they are.
pub(super) struct NextManifest<'a> {
    pub(super) parent_id: Option<&'a str>,
    pub(super) parent_manifest_hash: Value,
    pub(super) key_epoch_id: &'a str,
    pub(super) key_public_key: &'a str,
    pub(super) direct_grants: Value,
    pub(super) referenced_principal_heads: Value,
    pub(super) referenced_user_device_heads: Value,
}

/// A signed change and the manifest that it leads to.
pub(super) struct SignedFolderChange {
    pub(super) body: Value,
    pub(super) signed: SignedAccessEventResult,
    pub(super) derived: DerivedAccessManifestResult,
    pub(super) epoch: u64,
}

impl FolderChange<'_> {
    /// Signs the event with `body`, as the successor of the folder's current manifest.
    pub(super) fn sign_event<R: RngPort + ?Sized>(
        &self,
        rng: &mut R,
        body: Value,
    ) -> Result<(Value, SignedAccessEventResult), SyncError> {
        let dep_hashes = self.leaf.unique_sorted_path_hashes(self.destination)?;
        let event_id = random_uuid_v4(rng)?;
        let signed = sign_access_event(
            rng,
            &AccessEventSignInput {
                object_kind: "container",
                object_id: self.leaf.container_id,
                organization_id: self.leaf.organization_id,
                event_type: self.event_type,
                previous_manifest_hash: Some(self.leaf.manifest_hash),
                dependency_manifest_hashes: &dep_hashes,
                body: &body,
                event_id: &event_id,
                signed_at: self.signed_at,
            },
            self.author,
        )?;
        Ok((body, signed))
    }

    /// Signs the event with `body`, and derives the manifest that follows from it.
    pub(super) fn sign<R: RngPort + ?Sized>(
        &self,
        rng: &mut R,
        body: Value,
        next: NextManifest<'_>,
    ) -> Result<SignedFolderChange, SyncError> {
        let (body, signed) = self.sign_event(rng, body)?;
        let leaf = self.leaf;
        let epoch = leaf
            .epoch
            .checked_add(1)
            .ok_or_else(|| SyncError::protocol("manifest epoch overflow"))?;
        let derived = derive_container_manifest_from_state(&crate::json_obj! {
            "version": 1,
            "containerId": leaf.container_id,
            "organizationId": leaf.organization_id,
            "epoch": epoch,
            "previousManifestHash": leaf.manifest_hash,
            "eventHash": &signed.event_hash,
            "parentContainerId": next.parent_id,
            "parentManifestHash": next.parent_manifest_hash,
            "metadataDocumentId": leaf.metadata_document_id,
            "systemSlot": leaf.system_slot,
            "containerKeyEpochId": next.key_epoch_id,
            "containerKeyPublicKey": next.key_public_key,
            "directGrants": next.direct_grants,
            "referencedPrincipalHeads": next.referenced_principal_heads,
            "referencedUserDeviceHeads": next.referenced_user_device_heads,
        })?;
        Ok(SignedFolderChange {
            body,
            signed,
            derived,
            epoch,
        })
    }
}

impl SignedFolderChange {
    /// The plan head of a change that leaves the keys alone. A caller that changes
    /// or repeats keys sets those fields itself.
    pub(super) fn into_head(
        self,
        leaf: &ProjectionLeaf<'_>,
        parent_id: Option<&str>,
        effective_access_level: &str,
    ) -> ContainerMutationPlanHead {
        ContainerMutationPlanHead {
            container_id: leaf.container_id.to_owned(),
            organization_id: leaf.organization_id.to_owned(),
            parent_id: parent_id.map(str::to_owned),
            metadata_document_id: leaf.metadata_document_id.to_owned(),
            system_slot: leaf.system_slot.map(str::to_owned),
            epoch: self.epoch,
            event_hash: self.signed.event_hash,
            manifest_hash: self.derived.manifest_hash,
            body: self.body,
            event: self.signed.event,
            manifest: self.derived.manifest,
            state: self.derived.state,
            key_epoch: None,
            keyring: None,
            previous_keyring: None,
            wraps: Vec::new(),
            effective_access_level: effective_access_level.to_owned(),
        }
    }
}

impl ContainerMutationPlanHead {
    /// The path that `action` on this folder is posted to.
    pub(in crate::sync) fn endpoint(&self, action: &str) -> Result<String, SyncError> {
        validate_path_segment(&self.container_id, "containerId")?;
        Ok(format!("/containers/{}/{action}", self.container_id))
    }

    /// The signed event and the manifest that follows from it, as one bundle.
    pub(super) fn manifest_bundle_json(&self) -> Value {
        crate::json_obj! {
            "event": crate::json_obj! {
                "body": &self.body,
                "event": &self.event,
                "eventHash": &self.event_hash,
            },
            "manifest": &self.manifest,
            "manifestHash": &self.manifest_hash,
            "state": &self.state,
        }
    }
}
