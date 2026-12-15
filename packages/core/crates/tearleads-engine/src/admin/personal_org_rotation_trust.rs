//! Verified device-chain trust resolution, policy summary snapshot parsing, and
//! history loading helpers for [`super::personal_org_rotation`].

use std::collections::{BTreeMap, BTreeSet};

use serde_json::{Value, json};
use tearleads_client::ports::{ClockPort, HttpPort, StoragePort};
use tearleads_client::repos::identity_pins::get_trusted_user_identity_pin;
use tearleads_core::canonical::{StringMap, device_signer_name};
use tearleads_core::hash::sha256_bytes;
use tearleads_core::keying::base64::decode_canonical_base64;
use tearleads_core::keying::device::progress::HeldSigningKey;

use super::http::AdminHttpClient;
use super::policy_history::{
    PrincipalHistoryFetchRequest, VerifiedPrincipalHistorySummary,
    fetch_and_verify_principal_policy_history,
};
use super::policy_mutations::{
    CurrentPrincipalPolicySnapshot, MemberEncryptionTarget, OrganizationAuthorityDescriptor,
    PrincipalGrantEntry, PrincipalHeadRef, PrincipalMemberEnvelope, PrincipalProjectionEntry,
    parse_organization_authority_descriptor, unwrap_principal_secret_with_key,
};
use super::wire::{req_non_empty_str, req_obj, req_u64};
use crate::sync::crypto_kek_wrap::derive_principal_recipient_key_epoch_id;
use crate::sync::device_chain::{
    SyncUserDeviceChainParams, SyncedUserDeviceChain, sync_user_device_chain,
};
use crate::sync::document_sync_wire::WriterKeyIdentity;
use crate::sync::mutations::{
    CallerUnwrapKeys, GroupPrincipalPolicyRef, HistoricalGroupPrincipalHead, UserEncryptionTarget,
};
use crate::sync::principal_sync::PrincipalPolicySignerKey;
use crate::sync::{SyncError, WriterKeyMap, f64_to_u64, hex_lower};

pub(super) struct ResolvedRotationTrust {
    pub(super) policy_signers: Vec<PrincipalPolicySignerKey>,
    pub(super) writer_signers: WriterKeyMap,
    pub(super) member_targets: BTreeMap<String, MemberEncryptionTarget>,
    pub(super) user_targets: StringMap<UserEncryptionTarget>,
}

impl ResolvedRotationTrust {
    pub(super) fn new() -> Self {
        Self {
            policy_signers: Vec::new(),
            writer_signers: WriterKeyMap::new(),
            member_targets: BTreeMap::new(),
            user_targets: StringMap::new(),
        }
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
    let org_summary = fetch_and_verify_principal_policy_history(
        storage,
        client,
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
    fetch_and_verify_principal_policy_history(
        storage,
        client,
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
    json!({
        "currentHead": summary.head.to_json(),
        "states": summary.authority_states,
    })
}

pub(super) fn parse_snapshot_from_summary(
    summary: &VerifiedPrincipalHistorySummary,
) -> Result<CurrentPrincipalPolicySnapshot, SyncError> {
    let bundle = summary
        .current_bundle
        .as_ref()
        .ok_or_else(|| SyncError::protocol("verified policy summary missing currentBundle"))?;
    let payload_ciphertext = bundle
        .pointer("/currentPayload/ciphertext")
        .and_then(Value::as_str)
        .ok_or_else(|| SyncError::protocol("policy bundle missing currentPayload.ciphertext"))?
        .to_owned();
    Ok(CurrentPrincipalPolicySnapshot {
        head: summary.head.clone(),
        encapsulation_public_key: summary.encapsulation_public_key.clone(),
        payload_ciphertext,
        projection: parse_projection_entries(bundle.get("currentProjection"))?,
        grants: parse_grant_entries(bundle.get("currentGrants"))?,
        member_envelopes: parse_envelope_entries(bundle.get("currentMemberEnvelopes"))?,
    })
}

fn parse_projection_entries(
    val: Option<&Value>,
) -> Result<Vec<PrincipalProjectionEntry>, SyncError> {
    let arr = val
        .and_then(Value::as_array)
        .ok_or_else(|| SyncError::protocol("policy bundle missing currentProjection array"))?;
    arr.iter()
        .map(|m| {
            let obj = req_obj(m, "projection")?;
            Ok(PrincipalProjectionEntry {
                user_id: req_non_empty_str(obj, "userId", "projection")?,
                role: req_non_empty_str(obj, "role", "projection")?,
                identity_bundle_fingerprint: req_non_empty_str(
                    obj,
                    "identityBundleFingerprint",
                    "projection",
                )?,
            })
        })
        .collect()
}

fn parse_grant_entries(val: Option<&Value>) -> Result<Vec<PrincipalGrantEntry>, SyncError> {
    let arr = val
        .and_then(Value::as_array)
        .ok_or_else(|| SyncError::protocol("policy bundle missing currentGrants array"))?;
    arr.iter()
        .map(|g| {
            let obj = req_obj(g, "grant")?;
            Ok(PrincipalGrantEntry {
                container_id: req_non_empty_str(obj, "containerId", "grant")?,
                access_level: req_non_empty_str(obj, "accessLevel", "grant")?,
            })
        })
        .collect()
}

fn parse_envelope_entries(val: Option<&Value>) -> Result<Vec<PrincipalMemberEnvelope>, SyncError> {
    let arr = val
        .and_then(|v| {
            v.get("envelopes")
                .and_then(Value::as_array)
                .or_else(|| v.as_array())
        })
        .ok_or_else(|| SyncError::protocol("policy bundle missing currentMemberEnvelopes"))?;
    arr.iter()
        .map(|e| {
            let obj = req_obj(e, "envelope")?;
            Ok(PrincipalMemberEnvelope {
                user_id: req_non_empty_str(obj, "userId", "envelope")?,
                user_device_state_hash: req_non_empty_str(obj, "userDeviceStateHash", "envelope")?,
                user_key_epoch: req_u64(obj, "userKeyEpoch", "envelope")?,
                member_key_fingerprint: req_non_empty_str(obj, "memberKeyFingerprint", "envelope")?,
                kem_cipher_text: req_non_empty_str(obj, "kemCipherText", "envelope")?,
                wrapped_key: req_non_empty_str(obj, "wrappedKey", "envelope")?,
            })
        })
        .collect()
}

pub(super) fn build_group_policy_ref(
    summary: &VerifiedPrincipalHistorySummary,
    rotated_next: Option<(&PrincipalHeadRef, &str)>,
) -> GroupPrincipalPolicyRef {
    let mut historical_heads = Vec::new();
    let mut seen = BTreeSet::new();
    let (head, enc_pk) = if let Some((next_head, next_pk)) = rotated_next {
        let _ = seen.insert(next_head.state_hash.clone());
        let _ = seen.insert(summary.head.state_hash.clone());
        historical_heads.push(HistoricalGroupPrincipalHead {
            version: summary.head.version,
            key_epoch: summary.head.key_epoch,
            state_hash: summary.head.state_hash.clone(),
            key_fingerprint: summary.head.key_fingerprint.clone(),
            member_user_ids: summary.member_user_ids.clone(),
        });
        (next_head, next_pk.to_owned())
    } else {
        let _ = seen.insert(summary.head.state_hash.clone());
        (&summary.head, summary.encapsulation_public_key.clone())
    };
    for entry in &summary.authority_states {
        if let Some(h) = entry.get("head")
            && let (Some(ver), Some(ep), Some(sh), Some(fp)) = (
                h.get("version").and_then(Value::as_u64),
                h.get("keyEpoch").and_then(Value::as_u64),
                h.get("stateHash").and_then(Value::as_str),
                h.get("keyFingerprint").and_then(Value::as_str),
            )
            && seen.insert(sh.to_owned())
        {
            let member_user_ids = entry
                .get("projection")
                .and_then(Value::as_array)
                .map(|arr| {
                    arr.iter()
                        .filter_map(|m| m.get("userId").and_then(Value::as_str).map(str::to_owned))
                        .collect()
                })
                .unwrap_or_default();
            historical_heads.push(HistoricalGroupPrincipalHead {
                version: ver,
                key_epoch: ep,
                state_hash: sh.to_owned(),
                key_fingerprint: fp.to_owned(),
                member_user_ids,
            });
        }
    }
    GroupPrincipalPolicyRef {
        principal_id: head.principal_id.clone(),
        version: head.version,
        key_epoch: head.key_epoch,
        state_hash: head.state_hash.clone(),
        key_fingerprint: head.key_fingerprint.clone(),
        encapsulation_public_key_b64: enc_pk,
        member_user_ids: summary.member_user_ids.clone(),
        historical_heads,
    }
}

pub(super) fn unwrap_group_secret_into_caller_keys(
    snapshot: &CurrentPrincipalPolicySnapshot,
    caller_keys: &mut CallerUnwrapKeys,
) {
    let ep_id = derive_principal_recipient_key_epoch_id(
        "group",
        &snapshot.head.principal_id,
        snapshot.head.key_epoch,
        &snapshot.head.state_hash,
    );
    if caller_keys
        .group_secret_keys_by_epoch_id
        .contains_key(&ep_id)
    {
        return;
    }
    for env in &snapshot.member_envelopes {
        if let Some(sk) = caller_keys
            .user_secret_keys_by_fingerprint
            .get(&env.member_key_fingerprint)
            && let Ok(group_sk) = unwrap_principal_secret_with_key(
                &snapshot.member_envelopes,
                sk,
                &snapshot.encapsulation_public_key,
            )
        {
            let _ = caller_keys
                .group_secret_keys_by_epoch_id
                .insert(ep_id, group_sk);
            return;
        }
    }
}
