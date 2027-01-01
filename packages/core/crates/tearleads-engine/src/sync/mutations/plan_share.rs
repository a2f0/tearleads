//! Container share (`container.grant`) plan builder (`sharePlanCore.ts` parity).

use std::collections::BTreeMap;
use std::fmt;

use serde_json::Value;
use tearleads_client::ports::{BulkCryptoPort, RngPort};
use tearleads_core::canonical::StringMap;
use tearleads_core::keying::enums::ContainerAccessLevel;
use zeroize::Zeroizing;

use super::super::SyncError;
use super::super::crypto_kek_wrap::derive_user_recipient_key_epoch_id;
use super::ancestor_repair::carries_direct_grant;
use super::author::{
    ContainerDirectGrantInput, ContainerMutationAuthor, GroupPrincipalPolicyRef,
    UserEncryptionTarget,
};
use super::codec::plan_wire::DerivedStateWire;
use super::plan_helpers::{
    ProjectionLeaf, read_projection_leaf_wire, sort_grants_and_heads, sorted_by_fields,
    without_grants_of, without_group_head,
};
use super::plan_sign::{
    FolderChange, NextManifest, SignedFolderChange, assert_author_access, current_kek,
};
use super::projection_verify::ContainerProjectionWire;
use super::stale_levels::StaleLevels;
use super::wire_types::ContainerMutationPlanHead;
use super::wraps::{
    CallerUnwrapKeys, add_recipient_wrap, build_container_group_wrap, build_container_user_wrap,
    unwrap_container_kek_path_for_mutation,
};
use crate::sync::recipient_checkpoints::RecipientCheckpoints;
use crate::sync::trust::people_with_newer_keys::check_named_key;

/// Recipient for a `container.grant` (`share_container`) mutation.
#[derive(Debug, Clone)]
pub enum ContainerShareRecipient<'a> {
    /// Share directly with a user at `access_level`.
    User {
        /// Verified target user ML-KEM encryption key and device-chain head.
        target: &'a UserEncryptionTarget,
        /// `"read"`, `"write"`, or `"admin"`.
        access_level: &'a str,
    },
    /// Share with a managed group principal at `access_level`.
    Group {
        /// Verified current group principal policy head.
        policy: &'a GroupPrincipalPolicyRef,
        /// `"read"`, `"write"`, or `"admin"`.
        access_level: &'a str,
    },
}

/// Inputs for [`build_container_share_plan`].
pub struct ContainerSharePlanInput<'a> {
    /// Verified container writer projection to share.
    pub projection: ContainerProjectionWire<'a>,
    /// User or group recipient and access level to grant.
    pub recipient: &'a ContainerShareRecipient<'a>,
    /// Author identity and ML-DSA-87 signing keys.
    pub author: &'a ContainerMutationAuthor,
    /// Caller ML-KEM secret keys for unwrapping the container KEK.
    pub caller_keys: &'a CallerUnwrapKeys,
    /// Current verified group principal policy refs indexed by `principalId`.
    pub group_policies: &'a StringMap<GroupPrincipalPolicyRef>,
    /// The newest states this device has verified. No key is wrapped for an older one.
    pub checkpoints: &'a RecipientCheckpoints,
    /// Pre-unwrapped container KEKs indexed by `containerKeyEpochId`.
    pub known_keks: &'a StringMap<Zeroizing<[u8; 32]>>,
    /// ISO-8601 UTC `signedAt` timestamp.
    pub signed_at: &'a str,
}

impl<'a> ContainerSharePlanInput<'a> {
    /// Builds a share-plan input borrowing signing, unwrap, policy, and time
    /// context from `ctx`.
    #[must_use]
    pub const fn from_context(
        projection: ContainerProjectionWire<'a>,
        recipient: &'a ContainerShareRecipient<'a>,
        ctx: &'a super::workflows::ContainerMutationContext<'a>,
        checkpoints: &'a RecipientCheckpoints,
        known_keks: &'a StringMap<Zeroizing<[u8; 32]>>,
    ) -> Self {
        Self {
            projection,
            recipient,
            author: ctx.author,
            caller_keys: ctx.caller_keys,
            group_policies: ctx.group_policies,
            checkpoints,
            known_keks,
            signed_at: ctx.now_iso,
        }
    }
}

impl fmt::Debug for ContainerSharePlanInput<'_> {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("ContainerSharePlanInput")
            .field("recipient", &self.recipient)
            .field("author", &self.author)
            .field("known_keks_count", &self.known_keks.len())
            .finish_non_exhaustive()
    }
}

/// Authored container share plan ready for `POST /containers/{id}/share`.
#[derive(Debug, Clone)]
pub struct ContainerSharePlan {
    /// Plan head for ack correlation and atomic SQLite persistence.
    pub head: ContainerMutationPlanHead,
    /// Complete `ContainerMutationRequest` JSON.
    pub request: Value,
}

/// Builds a signed `container.grant` (`share_container`) plan keeping the
/// container's current KEK epoch and adding/updating a user or group recipient wrap.
///
/// # Errors
/// Returns [`SyncError::ContainerAuthorAccess`] if author lacks `Admin`,
/// [`SyncError::ContainerKekTargetUnreachable`] if target KEK cannot be unwrapped,
/// [`SyncError::Protocol`] if a container on the path lacks the newer key of a group,
/// [`SyncError::ContainerKekRepairRequired`] if this one lacks a newer key of the user,
/// or [`SyncError`] on signing/wrapping failure.
pub fn build_container_share_plan<C: BulkCryptoPort + ?Sized, R: RngPort + ?Sized>(
    crypto: &C,
    rng: &mut R,
    input: &ContainerSharePlanInput<'_>,
) -> Result<ContainerSharePlan, SyncError> {
    let leaf = read_projection_leaf_wire(input.projection)?;
    assert_author_access(
        input.projection,
        input.author,
        input.group_policies,
        ContainerAccessLevel::Admin,
    )?;
    let stale = StaleLevels::compared_with(input.projection, input.group_policies)?;
    if !stale.newer_group_keys.is_empty() {
        return Err(SyncError::Protocol(format!(
            "container {} or one above it needs a new key before it can be shared",
            leaf.container_id
        )));
    }
    if let ContainerShareRecipient::User {
        target,
        access_level,
    } = input.recipient
    {
        check_named_key(leaf.folder_state_ref(), target, access_level)?;
    }
    let unwrapped = unwrap_container_kek_path_for_mutation(
        crypto,
        input.projection,
        input.caller_keys,
        input.known_keks,
    )?;
    let target_kek = current_kek(&unwrapped, &leaf)?;
    // Whoever gets the first grant here could never rekey a folder above. Later
    // grants find the path current, as no rotation may leave it outdated.
    if !carries_direct_grant(input.projection) {
        let _ = leaf.as_parent()?.public_key.for_wrapping()?;
    }

    let spec = ShareRecipientSpec::from_recipient(input.recipient);
    let change = sign_share(rng, &leaf, &spec, input.author, input.signed_at)?;
    let (new_wrap, new_user_recipient_key) = match input.recipient {
        ContainerShareRecipient::User { target, .. } => {
            input.checkpoints.check_target(target)?;
            let (wrap, urk, _) = build_container_user_wrap(
                rng,
                leaf.key_epoch_id,
                &change.derived.manifest_hash,
                target,
                target_kek,
            )?;
            (wrap, Some((target.user_id.as_str(), urk)))
        }
        ContainerShareRecipient::Group { policy, .. } => {
            input.checkpoints.check_group(policy)?;
            let (wrap, _) = build_container_group_wrap(
                rng,
                leaf.key_epoch_id,
                &change.derived.manifest_hash,
                policy,
                target_kek,
            )?;
            (wrap, None)
        }
    };
    assemble_share_plan(SharePlanParts {
        leaf: &leaf,
        spec: &spec,
        group_policies: input.group_policies,
        change,
        new_wrap,
        new_user_recipient_key,
    })
}

struct ShareRecipientSpec<'a> {
    subject_type: &'a str,
    subject_id: &'a str,
    grant_json: Value,
    ref_principal_head: Value,
    ref_user_head: Value,
    extra_policy: Option<&'a GroupPrincipalPolicyRef>,
}

impl<'a> ShareRecipientSpec<'a> {
    fn from_recipient(recipient: &ContainerShareRecipient<'a>) -> Self {
        let (
            subject_type,
            subject_id,
            access_level,
            ref_principal_head,
            ref_user_head,
            extra_policy,
        ) = match recipient {
            ContainerShareRecipient::User {
                target,
                access_level,
            } => (
                "user",
                target.user_id.as_str(),
                *access_level,
                Value::Null,
                target.referenced_user_device_head_json(),
                None,
            ),
            ContainerShareRecipient::Group {
                policy,
                access_level,
            } => (
                "group",
                policy.principal_id.as_str(),
                *access_level,
                policy.referenced_principal_head_json(),
                Value::Null,
                Some(*policy),
            ),
        };
        let grant_json = ContainerDirectGrantInput {
            subject_type: subject_type.to_owned(),
            subject_id: subject_id.to_owned(),
            access_level: access_level.to_owned(),
        }
        .to_json();
        Self {
            subject_type,
            subject_id,
            grant_json,
            ref_principal_head,
            ref_user_head,
            extra_policy,
        }
    }
}

fn sign_share<R: RngPort + ?Sized>(
    rng: &mut R,
    leaf: &ProjectionLeaf<'_>,
    spec: &ShareRecipientSpec<'_>,
    author: &ContainerMutationAuthor,
    signed_at: &str,
) -> Result<SignedFolderChange, SyncError> {
    let body = crate::json_obj! {
        "eventType": "container.grant",
        "containerKeyEpochId": leaf.key_epoch_id,
        "containerKeyPublicKey": leaf.key_public_key,
        "grant": &spec.grant_json,
        "referencedPrincipalHead": &spec.ref_principal_head,
        "referencedUserDeviceHead": &spec.ref_user_head,
    };
    let mut next_grants = without_grants_of(
        leaf.direct_grants_json(),
        spec.subject_type,
        spec.subject_id,
    );
    next_grants.push(spec.grant_json.clone());

    let mut principal_heads = leaf.referenced_principal_heads_json();
    if !spec.ref_principal_head.is_null() {
        principal_heads = without_group_head(principal_heads, spec.subject_id);
        principal_heads.push(spec.ref_principal_head.clone());
    }

    let mut user_heads = leaf.referenced_user_device_heads_json();
    if !spec.ref_user_head.is_null() {
        user_heads.retain(|h| h.get("userId").and_then(Value::as_str) != Some(spec.subject_id));
        user_heads.push(spec.ref_user_head.clone());
    }
    let (direct_grants, referenced_principal_heads, referenced_user_device_heads) =
        sort_grants_and_heads(next_grants, principal_heads, user_heads);

    FolderChange {
        leaf,
        destination: None,
        event_type: "container.grant",
        author,
        signed_at,
    }
    .sign(
        rng,
        body,
        NextManifest {
            parent_id: leaf.parent_id,
            parent_manifest_hash: leaf.parent_manifest_hash_json(),
            key_epoch_id: leaf.key_epoch_id,
            key_public_key: leaf.key_public_key,
            direct_grants: direct_grants.into(),
            referenced_principal_heads: referenced_principal_heads.into(),
            referenced_user_device_heads: referenced_user_device_heads.into(),
        },
    )
}

struct SharePlanParts<'a> {
    leaf: &'a ProjectionLeaf<'a>,
    spec: &'a ShareRecipientSpec<'a>,
    group_policies: &'a StringMap<GroupPrincipalPolicyRef>,
    change: SignedFolderChange,
    new_wrap: Value,
    new_user_recipient_key: Option<(&'a str, Value)>,
}

fn assemble_share_plan(parts: SharePlanParts<'_>) -> Result<ContainerSharePlan, SyncError> {
    let user_recipient_keys = collect_share_user_recipient_keys(
        DerivedStateWire::from_derived(&parts.change.derived),
        parts.new_user_recipient_key,
    )?;
    let mut wraps = parts.leaf.current_wraps_json();
    add_recipient_wrap(&mut wraps, parts.new_wrap);

    let key_epoch = parts.leaf.require_key_epoch_json()?;
    let previous_keyring = parts.leaf.previous_keyring_json();
    let parent_kek_ref = parts.leaf.parent_kek_ref()?;
    let history_refs = parts.leaf.collect_same_epoch_history_refs()?;
    let extra_pol_slice: Vec<&GroupPrincipalPolicyRef> =
        parts.spec.extra_policy.into_iter().collect();
    let policy_refs = parts
        .leaf
        .collect_policy_refs(None, parts.group_policies, &extra_pol_slice);

    let request = crate::json_obj! {
        "body": &parts.change.body,
        "containerManifestHistoryRefs": history_refs,
        "event": &parts.change.signed.event,
        "expectedManifestHash": &parts.change.derived.manifest_hash,
        "keyEpoch": &key_epoch,
        "keyring": Value::Null,
        "parentKekRef": parent_kek_ref,
        "predecessorBridge": Value::Null,
        "previousContainerPathRefs": parts.leaf.path_refs()?,
        "previousManifestRef": parts.leaf.manifest_ref()?,
        "principalPolicyRefs": policy_refs,
        "userRecipientKeys": user_recipient_keys,
        "wraps": &wraps,
    };
    let head = ContainerMutationPlanHead {
        key_epoch: Some(key_epoch),
        previous_keyring,
        wraps,
        ..parts
            .change
            .into_head(parts.leaf, parts.leaf.parent_id, "admin")
    };
    Ok(ContainerSharePlan { head, request })
}

fn collect_share_user_recipient_keys(
    state: DerivedStateWire<'_>,
    new_user_recipient_key: Option<(&str, Value)>,
) -> Result<Vec<Value>, SyncError> {
    let direct_user_ids = state.direct_user_ids();
    let mut by_user: BTreeMap<String, Value> = BTreeMap::new();
    for head in state.user_device_heads_for(&direct_user_ids)? {
        let rec_ep_id =
            derive_user_recipient_key_epoch_id(head.user_id, head.user_key_epoch, head.state_hash);
        let _ = by_user.insert(
            head.user_id.to_owned(),
            crate::json_obj! {
                "userId": head.user_id,
                "userDeviceStateHash": head.state_hash,
                "userKeyEpoch": head.user_key_epoch,
                "recipientKeyEpochId": rec_ep_id,
                "recipientKeyFingerprint": head.key_fingerprint,
            },
        );
    }
    if let Some((uid, urk)) = new_user_recipient_key {
        let _ = by_user.insert(uid.to_owned(), urk);
    }
    for uid in &direct_user_ids {
        if !by_user.contains_key(uid) {
            return Err(SyncError::Protocol(format!(
                "Container share recipient key is missing for direct user grant {uid}"
            )));
        }
    }
    Ok(sorted_by_fields(
        by_user.into_values().collect(),
        &["userId"],
    ))
}
