//! What an administrator changes a folder with after the groups are current.

use tearleads_client::ports::{ClockPort, HttpPort, StoragePort};
use tearleads_core::canonical::StringMap;
use zeroize::Zeroizing;

use super::personal_org_rotation::PersonalOrgRotationActor;
use super::personal_org_rotation_trust::ResolvedRotationTrust;
use super::policy_snapshot::{
    build_group_policy_ref, file_group_keys, parse_snapshot_from_summary,
};
use super::shared_org_rotation::RotationRun;
use super::shared_org_rotation_policies::{LoadedOrganization, load_group};
use crate::sync::SyncError;
use crate::sync::http::SyncHttpClient;
use crate::sync::mutations::{
    CallerUnwrapKeys, ContainerMutationAuthor, ContainerMutationContext, GroupPrincipalPolicyRef,
    UserEncryptionTarget,
};

/// The keys of this user and the groups, as they stand.
pub(super) struct CurrentGroups {
    pub(super) author: ContainerMutationAuthor,
    caller_keys: CallerUnwrapKeys,
    policies: StringMap<GroupPrincipalPolicyRef>,
}

impl CurrentGroups {
    pub(super) fn load<S, H, K>(
        storage: &mut S,
        client: &mut SyncHttpClient<'_, H, K>,
        trust: &ResolvedRotationTrust,
        actor: &PersonalOrgRotationActor<'_>,
        run: &RotationRun<'_>,
        organization: &LoadedOrganization,
    ) -> Result<Self, SyncError>
    where
        S: StoragePort + ?Sized,
        H: HttpPort + ?Sized,
        K: ClockPort + ?Sized,
    {
        let mut caller_keys = CallerUnwrapKeys {
            user_secret_keys_by_fingerprint: actor.user_secret_keys_by_fingerprint.clone(),
            group_secret_keys_by_epoch_id: StringMap::new(),
        };
        let mut policies = StringMap::new();
        for head in &organization.descriptor.group_heads {
            if trust.unreadable_groups.contains(&head.principal_id) {
                continue;
            }
            let id = &head.principal_id;
            let (now, now_ms) = (run.now_iso, run.now_epoch_ms);
            let summary = load_group(storage, client, trust, organization, id, now, now_ms)?;
            let policy = build_group_policy_ref(&summary, None);
            let snapshot = parse_snapshot_from_summary(&summary)?;
            file_group_keys(&snapshot, &policy, &mut caller_keys);
            let _ = policies.insert(id.clone(), policy);
        }
        Ok(Self {
            author: ContainerMutationAuthor {
                organization_id: run.organization_id.to_owned(),
                signer_user_id: actor.user_id.to_owned(),
                signer_device_id: actor.signer_device_id.to_owned(),
                signer_public_key: actor.signer_signing_public_key.to_vec(),
                signer_secret_key: Zeroizing::new(actor.signer_signing_secret_key.to_vec()),
            },
            caller_keys,
            policies,
        })
    }

    /// What a change of a folder works with. Its key can be wrapped for `user_targets`.
    pub(super) const fn context<'a>(
        &'a self,
        trust: &'a ResolvedRotationTrust,
        user_targets: &'a StringMap<UserEncryptionTarget>,
        run: &'a RotationRun<'_>,
        signed_access_sink: &'a std::cell::RefCell<crate::sync::executor::SignedAccessSideEffects>,
    ) -> ContainerMutationContext<'a> {
        ContainerMutationContext {
            author: &self.author,
            caller_keys: &self.caller_keys,
            user_targets,
            user_chain_histories: Some(&trust.user_chain_histories),
            group_policies: &self.policies,
            unread_groups: Some(&trust.unreadable_groups),
            signer_public_keys: &trust.writer_signers,
            signed_access_sink: Some(signed_access_sink),
            now_iso: run.now_iso,
        }
    }
}
