//! Custom group creation/membership updates and idempotent folder group grants.

use std::collections::BTreeMap;
use tearleads_core::canonical::StringSet;

use serde_json::{Value, json};
use tearleads_client::ports::{BulkCryptoPort, ClockPort, HttpPort, RngPort, StoragePort};
use tearleads_client::repos::org_read_model::OrgContainerGrantRow;
use zeroize::Zeroizing;

use crate::admin::group_metadata::encrypt_group_metadata;
use crate::admin::http::AdminHttpClient;
use crate::admin::policy_mutations_ops::{
    AddGroupMemberInput, GroupPolicyUpdateContext, InitialGroupPolicyInput,
    OrgDirectorySuccessorInput, build_add_group_member_policy, build_initial_group_policy,
    build_organization_directory_successor_policy,
};
use crate::admin::policy_types::{
    CurrentPrincipalPolicySnapshot, MemberEncryptionTarget, OrganizationAuthorityDescriptor,
    PrincipalHeadRef, PrincipalMemberEnvelope, PrincipalProjectionEntry,
    encode_organization_authority_descriptor, parse_organization_authority_descriptor,
};
use crate::sync::http::SyncHttpClient;
use crate::sync::mutations::{
    ContainerMutationContext, ContainerShareRecipient, GroupPrincipalPolicyRef,
    fetch_single_container_projection, share_container,
};
use crate::sync::projections_wire::HeldProjectionCitations;
use crate::sync::validate_path_segment;

use super::SeedError;
use super::deterministic::{CONTINUITY_NAMESPACE, derive_seed_uuid};
use super::roster::{RegisteredSeedMember, RosterProvisioningContext, RosterSeedReport};
use super::roster_rematerialize::{
    RosterRematContext, commit_group_policy_with_rematerialization,
    merge_group_policies_with_named, snapshot_to_policy_ref,
};
use super::spec::{SeedFolderAccess, SeedFolderGrant, SeedFolderGrantSubject};

#[allow(clippy::too_many_arguments)]
pub(super) fn ensure_custom_group_with_members<S, HS, H, K, C, R>(
    client: &mut AdminHttpClient<'_, H, K>,
    mut remat_opt: Option<&mut RosterRematContext<'_, '_, '_, S, HS, K>>,
    crypto: &C,
    rng: &mut R,
    group_name: &str,
    members: &[RegisteredSeedMember],
    ctx: &mut RosterProvisioningContext<'_>,
    report: &mut RosterSeedReport,
) -> Result<GroupPrincipalPolicyRef, SeedError>
where
    S: StoragePort + ?Sized,
    HS: HttpPort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
    C: BulkCryptoPort + ?Sized,
    R: RngPort + ?Sized,
{
    let Some(mut snapshot) = ctx.existing_custom_groups.get(group_name).cloned() else {
        return create_new_custom_group(client, crypto, rng, group_name, members, ctx, report);
    };

    for m in members {
        if snapshot.projection.iter().any(|p| p.user_id == m.user_id) {
            continue;
        }
        validate_path_segment(&snapshot.head.principal_id, "groupId")?;
        let current_targets = collect_projection_targets(
            &snapshot.projection,
            &ctx.known_member_targets,
            ctx.owner_encryption_target,
        )?;
        let target_proj = m.to_member_projection(ctx.identity_trust_domain);
        let target_enc = m.to_encryption_target();
        let prev_key_epoch = snapshot.head.key_epoch;
        let mut signed = build_add_group_member_policy(
            rng,
            &ctx.signer,
            &AddGroupMemberInput {
                context: GroupPolicyUpdateContext {
                    current: &snapshot,
                    external_authority: Some(&ctx.admin_group_head),
                    signed_at: ctx.signed_at,
                    container_mutations: None,
                },
                target_member: &target_proj,
                target_encryption: &target_enc,
                current_member_targets: &current_targets,
                signer_encryption_secret_key: ctx.owner_encryption_secret_key,
            },
        )?;
        let pk_b64 = extract_encapsulation_public_key(&signed.request_json)?;
        let next_envs = extract_member_envelopes(&signed.request_json)?;
        let mut next_snap = snapshot.clone();
        next_snap.head = signed.head.clone();
        next_snap.encapsulation_public_key.clone_from(&pk_b64);
        next_snap.projection.push(target_proj.clone());
        let next_ref = snapshot_to_policy_ref(&next_snap);
        let grants = snapshot.grants.clone();
        let _ = commit_group_policy_with_rematerialization(
            client,
            remat_opt.as_deref_mut(),
            crypto,
            rng,
            &snapshot.head.principal_id,
            prev_key_epoch,
            &next_ref,
            &grants,
            None,
            &mut signed,
            ctx,
        )?;
        snapshot.encapsulation_public_key = pk_b64;
        snapshot.member_envelopes = next_envs;
        snapshot.head = signed.head;
        snapshot.projection.push(target_proj);
        report.custom_group_additions += 1;
    }
    ctx.existing_custom_groups
        .insert(group_name.to_owned(), snapshot.clone());
    Ok(snapshot_to_policy_ref(&snapshot))
}

fn create_new_custom_group<H, K, C, R>(
    client: &mut AdminHttpClient<'_, H, K>,
    crypto: &C,
    rng: &mut R,
    group_name: &str,
    members: &[RegisteredSeedMember],
    ctx: &mut RosterProvisioningContext<'_>,
    report: &mut RosterSeedReport,
) -> Result<GroupPrincipalPolicyRef, SeedError>
where
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
    C: BulkCryptoPort + ?Sized,
    R: RngPort + ?Sized,
{
    let meta_key = ctx.group_metadata_key.ok_or_else(|| {
        SeedError::InvalidSpec("Group metadata encryption context is unavailable".to_owned())
    })?;
    if meta_key.organization_id != ctx.organization_id {
        return Err(SeedError::InvalidSpec(format!(
            "Group metadata encryption key organization ({}) does not match roster organization ({})",
            meta_key.organization_id, ctx.organization_id
        )));
    }
    let group_id = derive_seed_uuid(
        ctx.owner_signing_private_key,
        CONTINUITY_NAMESPACE,
        &format!("{}/group/{group_name}", ctx.organization_id),
    )?;
    let mut init_proj = vec![ctx.owner_projection.clone()];
    let mut init_targets = vec![ctx.owner_encryption_target.clone()];
    let mut seen = StringSet::new();
    seen.insert(ctx.owner_projection.user_id.clone());
    for m in members {
        if seen.insert(m.user_id.clone()) {
            init_proj.push(m.to_member_projection(ctx.identity_trust_domain));
            init_targets.push(m.to_encryption_target());
        }
    }
    let payload_ct = encrypt_group_metadata(crypto, rng, &meta_key, &group_id, group_name)?;
    let signed_group = build_initial_group_policy(
        rng,
        &ctx.signer,
        &InitialGroupPolicyInput {
            group_id: &group_id,
            payload_ciphertext: &payload_ct,
            initial_projection: &init_proj,
            initial_member_targets: &init_targets,
            initial_grants: &[],
            // Direct group admins (founder is admin in `init_proj`) must not cite
            // `externalAuthority` per `check_initial_entry`.
            external_authority: None,
            signed_at: ctx.signed_at,
        },
    )?;
    let org_targets = collect_projection_targets(
        &ctx.organization_policy.projection,
        &ctx.known_member_targets,
        ctx.owner_encryption_target,
    )?;
    let (next_descriptor, next_org_payload_ct) =
        build_next_org_authority_descriptor(ctx, &signed_group.head)?;
    let signed_org = build_organization_directory_successor_policy(
        rng,
        &ctx.signer,
        &OrgDirectorySuccessorInput {
            current: &ctx.organization_policy,
            next_descriptor: &next_descriptor,
            admin_projection: &ctx.organization_policy.projection,
            admin_targets: &org_targets,
            signer_encryption_secret_key: None,
            signed_at: ctx.signed_at,
        },
    )?;
    let create_path = format!("/organizations/{}/groups", ctx.organization_id);
    let body = json!({
        "groupId": group_id,
        "initialGroupPolicy": signed_group.request_json,
        "organizationPolicy": signed_org.request_json,
    });
    let _ = client.post_json(&create_path, Some(&body), true)?;
    ctx.organization_policy.head = signed_org.head;
    ctx.organization_policy.payload_ciphertext = next_org_payload_ct;
    ctx.organization_policy.encapsulation_public_key =
        extract_encapsulation_public_key(&signed_org.request_json)?;
    ctx.organization_policy.member_envelopes = extract_member_envelopes(&signed_org.request_json)?;
    let pk_b64 = extract_encapsulation_public_key(&signed_group.request_json)?;
    let created = CurrentPrincipalPolicySnapshot {
        head: signed_group.head,
        encapsulation_public_key: pk_b64,
        payload_ciphertext: payload_ct,
        projection: init_proj,
        grants: Vec::new(),
        member_envelopes: extract_member_envelopes(&signed_group.request_json)?,
    };
    ctx.existing_custom_groups
        .insert(group_name.to_owned(), created.clone());
    report.groups_created += 1;
    Ok(snapshot_to_policy_ref(&created))
}

pub(super) fn build_next_org_authority_descriptor(
    ctx: &RosterProvisioningContext<'_>,
    new_group_head: &PrincipalHeadRef,
) -> Result<(OrganizationAuthorityDescriptor, String), SeedError> {
    let current =
        parse_organization_authority_descriptor(&ctx.organization_policy.payload_ciphertext)?;
    if current.organization_id != ctx.organization_id
        || current.admin_group_id != ctx.admin_group_id
        || current.member_group_id != ctx.member_group_id
    {
        return Err(SeedError::InvalidSpec(
            "current organization policy descriptor disagrees with roster context identifiers"
                .to_owned(),
        ));
    }
    // Preserve every group head from the verified organization directory (even
    // custom groups omitted from `existing_custom_groups` or sharing a display name).
    let mut heads_by_id = tearleads_core::canonical::collect_btree_map(
        current
            .group_heads
            .into_iter()
            .map(|h| (h.principal_id.clone(), h)),
    );
    heads_by_id.insert(
        ctx.admin_group_head.principal_id.clone(),
        ctx.admin_group_head.clone(),
    );
    heads_by_id.insert(
        ctx.member_group_policy.head.principal_id.clone(),
        ctx.member_group_policy.head.clone(),
    );
    for existing in ctx.existing_custom_groups.values() {
        heads_by_id.insert(existing.head.principal_id.clone(), existing.head.clone());
    }
    heads_by_id.insert(new_group_head.principal_id.clone(), new_group_head.clone());
    let next_descriptor = OrganizationAuthorityDescriptor {
        organization_id: ctx.organization_id.to_owned(),
        admin_group_id: ctx.admin_group_id.to_owned(),
        member_group_id: ctx.member_group_id.to_owned(),
        group_heads: heads_by_id.into_values().collect(),
    };
    let encoded = encode_organization_authority_descriptor(&next_descriptor)?;
    Ok((next_descriptor, encoded))
}

pub(super) fn extract_encapsulation_public_key(request_json: &Value) -> Result<String, SeedError> {
    request_json
        .get("state")
        .and_then(|s| s.get("encapsulationPublicKey"))
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .map(str::to_owned)
        .ok_or_else(|| {
            SeedError::Sync(crate::sync::SyncError::protocol(
                "signed group policy missing non-empty state.encapsulationPublicKey",
            ))
        })
}

pub(super) fn extract_member_envelopes(
    request_json: &Value,
) -> Result<Vec<PrincipalMemberEnvelope>, SeedError> {
    let items = request_json
        .get("memberEnvelopes")
        .and_then(Value::as_array)
        .ok_or_else(|| {
            SeedError::Sync(crate::sync::SyncError::protocol(
                "signed policy request missing memberEnvelopes array",
            ))
        })?;
    let mut out = Vec::with_capacity(items.len());
    for item in items {
        let env = (|| {
            Some(PrincipalMemberEnvelope {
                user_id: item.get("userId")?.as_str()?.to_owned(),
                user_device_state_hash: item.get("userDeviceStateHash")?.as_str()?.to_owned(),
                user_key_epoch: item.get("userKeyEpoch")?.as_u64()?,
                member_key_fingerprint: item.get("memberKeyFingerprint")?.as_str()?.to_owned(),
                kem_cipher_text: item.get("kemCipherText")?.as_str()?.to_owned(),
                wrapped_key: item.get("wrappedKey")?.as_str()?.to_owned(),
            })
        })()
        .ok_or_else(|| {
            SeedError::Sync(crate::sync::SyncError::protocol(
                "signed policy request contains malformed memberEnvelope",
            ))
        })?;
        out.push(env);
    }
    Ok(out)
}

pub(super) fn collect_projection_targets(
    projection: &[PrincipalProjectionEntry],
    known_targets: &BTreeMap<String, MemberEncryptionTarget>,
    owner_target: &MemberEncryptionTarget,
) -> Result<Vec<MemberEncryptionTarget>, SeedError> {
    let mut out = Vec::with_capacity(projection.len());
    for entry in projection {
        if let Some(t) = known_targets.get(&entry.user_id) {
            out.push(t.clone());
        } else if entry.user_id == owner_target.user_id {
            out.push(owner_target.clone());
        } else {
            return Err(SeedError::InvalidSpec(format!(
                "missing encryption target for principal member {}",
                entry.user_id
            )));
        }
    }
    Ok(out)
}

/// Checks whether `existing_grants` already satisfies `(folder_id, group_id, access)`
/// (an existing `"admin"` grant covers `"read"` and `"write"`, and `"write"` covers `"read"`).
#[must_use]
pub fn folder_grant_already_held(
    existing_grants: &[OrgContainerGrantRow],
    folder_id: &str,
    group_id: &str,
    access: SeedFolderAccess,
) -> bool {
    folder_subject_grant_already_held(existing_grants, folder_id, "group", group_id, access)
}

pub(super) fn folder_subject_grant_already_held(
    existing_grants: &[OrgContainerGrantRow],
    folder_id: &str,
    subject_type: &str,
    subject_id: &str,
    access: SeedFolderAccess,
) -> bool {
    existing_grants.iter().any(|g| {
        g.container_id == folder_id
            && g.subject.subject_type() == subject_type
            && g.subject.subject_id() == subject_id
            && match g.access_level.as_str() {
                "admin" => true,
                "write" => matches!(access, SeedFolderAccess::Read | SeedFolderAccess::Write),
                "read" => access == SeedFolderAccess::Read,
                _ => false,
            }
    })
}

/// Applies declared folder group grants idempotently via
/// [`crate::sync::mutations::share_container`], returning the count of newly
/// created grants (`grantFolder` parity). Refreshes `folder_projection` from
/// the server after each share so subsequent grants, documents, and child
/// folders cite the latest verified container manifest.
///
/// # Errors
/// Returns [`SeedError`] if a referenced group is missing or `share_container` fails.
#[allow(clippy::too_many_arguments)]
pub fn grant_folder_groups<S, H, K, C, R>(
    storage: &mut S,
    client: &mut SyncHttpClient<'_, H, K>,
    crypto: &C,
    rng: &mut R,
    held: &mut HeldProjectionCitations,
    folder_id: &str,
    folder_projection: &mut Value,
    grants: &[SeedFolderGrant],
    group_policies_by_name: &tearleads_core::canonical::StringMap<GroupPrincipalPolicyRef>,
    existing_grants: &[OrgContainerGrantRow],
    mutation_ctx: &ContainerMutationContext<'_>,
    known_keks: &mut tearleads_core::canonical::StringMap<Zeroizing<[u8; 32]>>,
) -> Result<usize, SeedError>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
    C: BulkCryptoPort + ?Sized,
    R: RngPort + ?Sized,
{
    let merged_policies =
        merge_group_policies_with_named(mutation_ctx.group_policies, group_policies_by_name);
    let effective_ctx = ContainerMutationContext {
        author: mutation_ctx.author,
        caller_keys: mutation_ctx.caller_keys,
        user_targets: mutation_ctx.user_targets,
        user_chain_histories: mutation_ctx.user_chain_histories,
        group_policies: &merged_policies,
        unread_groups: None,
        signer_public_keys: mutation_ctx.signer_public_keys,
        now_iso: mutation_ctx.now_iso,
    };

    let mut granted = 0_usize;
    for grant in grants {
        let SeedFolderGrantSubject::Group(ref group_name) = grant.subject else {
            continue;
        };
        let Some(policy_ref) = group_policies_by_name.get(group_name) else {
            return Err(SeedError::InvalidSpec(format!(
                "The group {group_name} does not exist."
            )));
        };
        if folder_grant_already_held(
            existing_grants,
            folder_id,
            &policy_ref.principal_id,
            grant.access,
        ) || projection_already_grants_group(
            folder_projection,
            &policy_ref.principal_id,
            grant.access,
        ) {
            continue;
        }
        let recipient = ContainerShareRecipient::Group {
            policy: policy_ref,
            access_level: grant.access.as_str(),
        };
        let _ = share_container(
            storage,
            client,
            crypto,
            rng,
            held,
            folder_id,
            folder_projection.clone(),
            &recipient,
            None,
            &effective_ctx,
            known_keks,
        )?;
        *folder_projection =
            fetch_single_container_projection(storage, client, held, folder_id, &effective_ctx)?;
        granted += 1;
    }
    Ok(granted)
}

pub(super) fn projection_already_grants_subject(
    folder_projection: &Value,
    subject_type: &str,
    subject_id: &str,
    access: SeedFolderAccess,
) -> bool {
    folder_projection
        .get("path")
        .and_then(Value::as_array)
        .and_then(|p| p.last())
        .and_then(|b| b.get("state"))
        .and_then(|s| s.get("directGrants"))
        .and_then(Value::as_array)
        .is_some_and(|grants| {
            grants.iter().any(|g| {
                g.get("subjectType").and_then(Value::as_str) == Some(subject_type)
                    && g.get("subjectId").and_then(Value::as_str) == Some(subject_id)
                    && match g.get("accessLevel").and_then(Value::as_str) {
                        Some("admin") => true,
                        Some("write") => {
                            matches!(access, SeedFolderAccess::Read | SeedFolderAccess::Write)
                        }
                        Some("read") => access == SeedFolderAccess::Read,
                        _ => false,
                    }
            })
        })
}

pub(super) fn projection_already_grants_group(
    folder_projection: &Value,
    group_id: &str,
    access: SeedFolderAccess,
) -> bool {
    projection_already_grants_subject(folder_projection, "group", group_id, access)
}
