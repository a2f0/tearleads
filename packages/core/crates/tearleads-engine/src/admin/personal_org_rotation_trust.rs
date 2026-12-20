//! Verified device-chain trust resolution and history loading helpers for [`super::personal_org_rotation`].

use std::collections::BTreeSet;

use serde_json::Value;
use tearleads_client::ports::{ClockPort, HttpPort, StoragePort};
use tearleads_client::repos::identity_pins::get_trusted_user_identity_pin;
use tearleads_core::canonical::{StringMap, device_signer_name};
use tearleads_core::hash::sha256_bytes;
use tearleads_core::keying::base64::decode_canonical_base64;
use tearleads_core::keying::device::progress::HeldSigningKey;

use super::http::AdminHttpClient;
use super::personal_org_rotation::PersonalOrgRotationActor;
use super::policy_history::{
    PrincipalHistoryFetchRequest, VerifiedPrincipalHistorySummary, read_principal_history,
};
use super::policy_mutations::{
    MemberEncryptionTarget, OrganizationAuthorityDescriptor,
    parse_organization_authority_descriptor,
};
use super::policy_snapshot::parse_snapshot_from_summary;
use crate::auth::current_enrollment::require_active_signer;
use crate::sync::device_chain::{
    SyncUserDeviceChainParams, SyncedUserDeviceChain, sync_user_device_chain,
};
use crate::sync::document_sync_wire::WriterKeyIdentity;
use crate::sync::mutations::UserEncryptionTarget;
use crate::sync::principal_sync::PrincipalPolicySignerKey;
use crate::sync::verified_read::ask_again_if_older;
use crate::sync::{SyncError, WriterKeyMap, f64_to_u64, hex_lower};

pub(super) struct ResolvedRotationTrust {
    pub(super) policy_signers: Vec<PrincipalPolicySignerKey>,
    pub(super) writer_signers: WriterKeyMap,
    pub(super) member_targets: StringMap<MemberEncryptionTarget>,
    pub(super) user_targets: StringMap<UserEncryptionTarget>,
    /// Groups whose policy was refused. A folder that is shared with one of them
    /// cannot get a new key, and neither can the groups it is shared with too.
    pub(super) unreadable_groups: BTreeSet<String>,
    /// Whether the organization is shared, so that administrators whom this
    /// install does not know may have signed its policies.
    pub(super) is_shared: bool,
}

impl ResolvedRotationTrust {
    pub(super) fn new() -> Self {
        Self {
            policy_signers: Vec::new(),
            writer_signers: WriterKeyMap::new(),
            member_targets: StringMap::new(),
            user_targets: StringMap::new(),
            unreadable_groups: BTreeSet::new(),
            is_shared: false,
        }
    }

    /// Nothing is wrapped for `user_id` any more.
    pub(super) fn remove_target(&mut self, user_id: &str) {
        let _ = self.member_targets.remove(user_id);
        let _ = self.user_targets.remove(user_id);
    }

    fn add_policy_signer(&mut self, uid: &str, fp: &str, pk: Vec<u8>) {
        if !self
            .policy_signers
            .iter()
            .any(|s| s.user_id == uid && s.signing_key_fingerprint == fp)
        {
            self.policy_signers.push(PrincipalPolicySignerKey {
                user_id: uid.to_owned(),
                signing_key_fingerprint: fp.to_owned(),
                signing_public_key: pk,
            });
        }
    }

    fn add_writer_signer(&mut self, uid: &str, device_id: &str, fp: &str, pk: Vec<u8>) {
        let key = WriterKeyIdentity::new(uid, device_id, fp);
        if !self.writer_signers.contains_key(&key) {
            let _ = self.writer_signers.insert(key, pk);
        }
    }

    pub(super) fn register_verified_user_chain(
        &mut self,
        user_id: &str,
        root_signing_pk: &[u8],
        synced: &SyncedUserDeviceChain,
    ) -> Result<(), SyncError> {
        let root_fp = hex_lower(&sha256_bytes(root_signing_pk));
        self.add_policy_signer(user_id, &root_fp, root_signing_pk.to_vec());
        self.add_writer_signer(user_id, "root", &root_fp, root_signing_pk.to_vec());
        self.add_writer_signer(
            user_id,
            &format!("signing-key:{root_fp}"),
            &root_fp,
            root_signing_pk.to_vec(),
        );
        self.register_chain_device_signers(user_id, synced);
        self.register_chain_head_target(user_id, synced)
    }

    fn register_chain_device_signers(&mut self, user_id: &str, synced: &SyncedUserDeviceChain) {
        let state_hashes: Vec<String> = synced
            .advance
            .state_hashes
            .iter()
            .map(|h| hex_lower(h))
            .collect();
        for (idx, dev) in synced.chain.devices.iter().enumerate() {
            let HeldSigningKey::Bytes(ref pk) = dev.signing_public_key else {
                continue;
            };
            self.add_policy_signer(user_id, &dev.signing_key_fingerprint, pk.clone());
            self.add_writer_signer(
                user_id,
                &dev.device_id,
                &dev.signing_key_fingerprint,
                pk.clone(),
            );
            let added_ver = synced
                .advance
                .added_devices
                .get(idx)
                .map_or(1_u64, |a| f64_to_u64(a.added_version).unwrap_or(1));
            let removed_ver = synced
                .advance
                .added_devices
                .get(idx)
                .and_then(|a| a.removed_version)
                .and_then(|v| f64_to_u64(v).ok());
            for (v_idx, sh) in state_hashes.iter().enumerate() {
                let ver = u64::try_from(v_idx + 1).unwrap_or(u64::MAX);
                if ver >= added_ver
                    && removed_ver.is_none_or(|r| ver < r)
                    && let Some(canon) = device_signer_name(&dev.device_id, sh)
                {
                    self.add_writer_signer(
                        user_id,
                        &canon,
                        &dev.signing_key_fingerprint,
                        pk.clone(),
                    );
                }
            }
        }
    }

    fn register_chain_head_target(
        &mut self,
        user_id: &str,
        synced: &SyncedUserDeviceChain,
    ) -> Result<(), SyncError> {
        let head_hash =
            synced.chain.head_state_hash.clone().ok_or_else(|| {
                SyncError::protocol("verified device chain missing head stateHash")
            })?;
        let head_epoch = f64_to_u64(synced.chain.head_key_epoch)?;
        let head_epoch_u32 = u32::try_from(head_epoch)
            .map_err(|_| SyncError::protocol("head_key_epoch exceeds u32"))?;
        let head_pk_b64 = synced
            .advance
            .opened_key_epochs
            .last()
            .map(|e| e.user_encryption_public_key.as_str())
            .ok_or_else(|| {
                SyncError::protocol("verified device chain missing head encryption key")
            })?;
        let head_pk = decode_canonical_base64(head_pk_b64)
            .ok_or_else(|| SyncError::crypto("head encryption public key invalid base64"))?;
        let head_fp = hex_lower(&sha256_bytes(&head_pk));
        let _ = self.member_targets.insert(
            user_id.to_owned(),
            MemberEncryptionTarget {
                user_id: user_id.to_owned(),
                user_device_state_hash: head_hash.clone(),
                user_key_epoch: head_epoch,
                public_key: head_pk.clone(),
            },
        );
        let _ = self.user_targets.insert(
            user_id.to_owned(),
            UserEncryptionTarget {
                user_id: user_id.to_owned(),
                user_device_state_hash: head_hash,
                user_key_epoch: head_epoch_u32,
                public_key: head_pk,
                key_fingerprint: head_fp,
            },
        );
        Ok(())
    }
}

/// Reads the devices of the user who rotates, and trusts them. Nothing is sent,
/// not even a rotation stored earlier, for a device that was removed itself.
/// Reads a user's device chain, and checks it against the root keys.
pub(super) fn read_device_chain<S, H, K>(
    storage: &mut S,
    client: &mut AdminHttpClient<'_, H, K>,
    user_id: &str,
    root_signing_public_key: &[u8],
    root_recovery_public_key: &[u8],
    now_iso: &str,
) -> Result<SyncedUserDeviceChain, SyncError>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
{
    ask_again_if_older(|| {
        sync_user_device_chain(
            storage,
            client.as_sync_client_mut(),
            SyncUserDeviceChainParams {
                user_id,
                root_signing_public_key,
                root_recovery_public_key,
                starting_chain: None,
                now_iso,
            },
        )
    })
}

pub(super) fn trust_own_devices<S, H, K>(
    storage: &mut S,
    client: &mut AdminHttpClient<'_, H, K>,
    actor: &PersonalOrgRotationActor<'_>,
    now_iso: &str,
) -> Result<ResolvedRotationTrust, SyncError>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
{
    let own_chain = read_device_chain(
        storage,
        client,
        actor.user_id,
        actor.root_signing_public_key,
        actor.root_recovery_public_key,
        now_iso,
    )?;
    require_active_signer(&own_chain, actor.device_id)?;
    let mut trust = ResolvedRotationTrust::new();
    trust.register_verified_user_chain(actor.user_id, actor.root_signing_public_key, &own_chain)?;
    Ok(trust)
}

pub(super) fn ensure_member_targets_resolved<S, H, K>(
    storage: &mut S,
    client: &mut AdminHttpClient<'_, H, K>,
    trust: &mut ResolvedRotationTrust,
    user_ids: &[String],
    now_iso: &str,
) -> Result<(), SyncError>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
{
    let api_origin = client.as_sync_client().api_origin().to_owned();
    for uid in user_ids {
        if trust.member_targets.contains_key(uid) {
            continue;
        }
        let pin = get_trusted_user_identity_pin(storage, &api_origin, uid)?.ok_or_else(|| {
            SyncError::Protocol(format!("missing trusted identity pin for member {uid}"))
        })?;
        let root_sig = decode_canonical_base64(&pin.signing_public_key)
            .ok_or_else(|| SyncError::crypto("pinned signingPublicKey invalid base64"))?;
        let root_rec = decode_canonical_base64(&pin.encapsulation_public_key)
            .ok_or_else(|| SyncError::crypto("pinned encapsulationPublicKey invalid base64"))?;
        let synced = sync_user_device_chain(
            storage,
            client.as_sync_client_mut(),
            SyncUserDeviceChainParams {
                user_id: uid,
                root_signing_public_key: &root_sig,
                root_recovery_public_key: &root_rec,
                starting_chain: None,
                now_iso,
            },
        )?;
        trust.register_verified_user_chain(uid, &root_sig, &synced)?;
    }
    Ok(())
}

pub(super) fn load_org_and_descriptor<S, H, K>(
    storage: &mut S,
    client: &mut AdminHttpClient<'_, H, K>,
    trust: &ResolvedRotationTrust,
    organization_id: &str,
    now_iso: &str,
    now_epoch_ms: i64,
) -> Result<
    (
        VerifiedPrincipalHistorySummary,
        OrganizationAuthorityDescriptor,
    ),
    SyncError,
>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
{
    let org_summary = read_history(
        storage,
        client,
        trust,
        &PrincipalHistoryFetchRequest {
            organization_id,
            principal_type: "organization",
            principal_id: organization_id,
            pinned_state_hash: None,
            signers: &trust.policy_signers,
            external_authority: None,
            expected_references: &[],
            now_iso,
            now_epoch_ms,
            stage_id: None,
        },
    )?;
    let snap = parse_snapshot_from_summary(&org_summary)?;
    let desc = parse_organization_authority_descriptor(&snap.payload_ciphertext)?;
    Ok((org_summary, desc))
}

#[allow(clippy::too_many_arguments)]
pub(super) fn load_group_summary<S, H, K>(
    storage: &mut S,
    client: &mut AdminHttpClient<'_, H, K>,
    trust: &ResolvedRotationTrust,
    organization_id: &str,
    group_id: &str,
    pinned_state_hash: Option<&str>,
    external_authority: Option<&Value>,
    now_iso: &str,
    now_epoch_ms: i64,
) -> Result<VerifiedPrincipalHistorySummary, SyncError>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
{
    read_history(
        storage,
        client,
        trust,
        &PrincipalHistoryFetchRequest {
            organization_id,
            principal_type: "group",
            principal_id: group_id,
            pinned_state_hash,
            signers: &trust.policy_signers,
            external_authority,
            expected_references: &[],
            now_iso,
            now_epoch_ms,
            stage_id: None,
        },
    )
}

fn read_history<S, H, K>(
    storage: &mut S,
    client: &mut AdminHttpClient<'_, H, K>,
    trust: &ResolvedRotationTrust,
    request: &PrincipalHistoryFetchRequest<'_>,
) -> Result<VerifiedPrincipalHistorySummary, SyncError>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
{
    ask_again_if_older(|| read_principal_history(storage, client, request, trust.is_shared))
}

pub(super) fn find_group_head_hash<'a>(
    desc: &'a OrganizationAuthorityDescriptor,
    group_id: &str,
) -> Option<&'a str> {
    desc.group_heads
        .iter()
        .find(|h| h.principal_id == group_id)
        .map(|h| h.state_hash.as_str())
}

pub(super) fn build_ext_auth_json(summary: &VerifiedPrincipalHistorySummary) -> Value {
    summary.external_authority()
}
