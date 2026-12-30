//! Verified device-chain trust resolution and history loading helpers for [`super::personal_org_rotation`].

use serde_json::Value;
use tearleads_client::ports::{ClockPort, HttpPort, StoragePort};
use tearleads_client::repos::RepoError;
use tearleads_client::repos::identity_pins::{
    get_effective_user_identity_pin, is_device_chain_scope,
};
use tearleads_core::canonical::{StringMap, StringSet};
use tearleads_core::hash::sha256_bytes;
use tearleads_core::keying::base64::decode_canonical_base64;
use tearleads_core::keying::device::progress::HeldSigningKey;

use super::http::AdminHttpClient;
use super::personal_org_rotation::PersonalOrgRotationActor;
use super::personal_org_rotation_acks::GroupSummaryRead;
use super::policy_history::{
    PrincipalHistoryFetchRequest, VerifiedPrincipalHistorySummary, read_principal_history,
};
use super::policy_mutations::{
    MemberEncryptionTarget, OrganizationAuthorityDescriptor,
    parse_organization_authority_descriptor,
};
use super::policy_snapshot::parse_snapshot_from_summary;
use crate::auth::current_enrollment::require_own_device;
use crate::sync::device_chain::{
    SyncUserDeviceChainParams, SyncedUserDeviceChain, sync_user_device_chain_for_org,
};
use crate::sync::ids::StateHash;
use crate::sync::mutations::UserEncryptionTarget;
use crate::sync::principal_sync::PrincipalPolicySignerKey;
use crate::sync::verified_read::ask_again_if_older;
use crate::sync::vouched_users::of_devices;
use crate::sync::{
    SyncError, TrustedUserChainHistory, WriterKeyMap, f64_to_u64, hex_lower,
    register_synced_chain_signers,
};

pub(super) struct ResolvedRotationTrust {
    pub(super) policy_signers: Vec<PrincipalPolicySignerKey>,
    pub(super) writer_signers: WriterKeyMap,
    pub(super) member_targets: StringMap<MemberEncryptionTarget>,
    pub(super) user_targets: StringMap<UserEncryptionTarget>,
    /// Groups whose policy was refused. A folder that is shared with one of them
    /// cannot get a new key, and neither can the groups it is shared with too.
    pub(super) unreadable_groups: StringSet,
    /// Whether the organization is shared, so that administrators whom this
    /// install does not know may have signed its policies.
    pub(super) is_shared: bool,
    pub(super) user_chain_histories: StringMap<TrustedUserChainHistory>,
}

impl ResolvedRotationTrust {
    pub(super) fn new() -> Self {
        Self {
            policy_signers: Vec::new(),
            writer_signers: WriterKeyMap::new(),
            member_targets: StringMap::new(),
            user_targets: StringMap::new(),
            unreadable_groups: StringSet::new(),
            is_shared: false,
            user_chain_histories: StringMap::new(),
        }
    }

    /// Drops all trust material for a refused `user_id`, so neither wraps nor
    /// policy/folder signature checks accept their keys during the rest of this run.
    pub(super) fn remove_target(&mut self, user_id: &str) {
        let _ = self.member_targets.remove(user_id);
        let _ = self.user_targets.remove(user_id);
        self.policy_signers.retain(|s| s.user_id != user_id);
        self.writer_signers
            .retain(|id, _| id.writer_user_id != user_id);
        let _ = self.user_chain_histories.remove(user_id);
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

    pub(super) fn register_verified_user_chain(
        &mut self,
        user_id: &str,
        root_signing_pk: &[u8],
        synced: &SyncedUserDeviceChain,
    ) -> Result<(), SyncError> {
        let root_fp = hex_lower(&sha256_bytes(root_signing_pk));
        self.add_policy_signer(user_id, &root_fp, root_signing_pk.to_vec());
        for dev in &synced.chain.devices {
            if let HeldSigningKey::Bytes(ref pk) = dev.signing_public_key {
                self.add_policy_signer(user_id, &dev.signing_key_fingerprint, pk.clone());
            }
        }
        register_synced_chain_signers(
            &mut self.user_chain_histories,
            &mut self.writer_signers,
            root_signing_pk,
            synced,
        )?;
        self.register_chain_head_target(user_id, synced)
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

/// The failure of a read as a refusal of what the server said, unless it is about the root
/// keys: those are the caller's, so the server has no part in it if this device has pinned
/// others.
fn unless_about_root_keys(err: SyncError) -> SyncError {
    match err {
        SyncError::Repo(RepoError::EquivocationDetected(ref eq))
            if !is_device_chain_scope(&eq.scope) =>
        {
            SyncError::Protocol(err.to_string())
        }
        err => err,
    }
}

/// Reads a user's device chain, and checks it against the root keys.
pub(super) fn read_device_chain<S, H, K>(
    storage: &mut S,
    client: &mut AdminHttpClient<'_, H, K>,
    organization_id: Option<&str>,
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
        sync_user_device_chain_for_org(
            storage,
            client.as_sync_client_mut(),
            organization_id,
            SyncUserDeviceChainParams {
                user_id,
                root_signing_public_key,
                root_recovery_public_key,
                starting_chain: None,
                now_iso,
            },
        )
        .map_err(unless_about_root_keys)
    })
}

/// Reads the devices of the user who rotates, and trusts them. Nothing is sent,
/// not even a rotation stored earlier, for a device that was removed itself.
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
    let mut trust = ResolvedRotationTrust::new();
    refresh_own_devices(storage, client, actor, &mut trust, now_iso)?;
    Ok(trust)
}

/// Re-reads the rotating user's device chain into `trust` and confirms this
/// device is still enrolled.
pub(super) fn refresh_own_devices<S, H, K>(
    storage: &mut S,
    client: &mut AdminHttpClient<'_, H, K>,
    actor: &PersonalOrgRotationActor<'_>,
    trust: &mut ResolvedRotationTrust,
    now_iso: &str,
) -> Result<(), SyncError>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
{
    let own_chain = read_device_chain(
        storage,
        client,
        None,
        actor.user_id,
        actor.root_signing_public_key,
        actor.root_recovery_public_key,
        now_iso,
    )
    .map_err(|err| of_devices(actor.user_id, err))?;
    require_own_device(
        storage,
        client.as_sync_client().api_origin(),
        actor.user_id,
        actor.device_id,
        &own_chain.chain,
    )?;
    trust.register_verified_user_chain(actor.user_id, actor.root_signing_public_key, &own_chain)
}

pub(super) fn ensure_member_targets_resolved<S, H, K>(
    storage: &mut S,
    client: &mut AdminHttpClient<'_, H, K>,
    organization_id: &str,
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
        let pin =
            get_effective_user_identity_pin(storage, &api_origin, Some(organization_id), uid)?
                .ok_or_else(|| {
                    SyncError::Protocol(format!("missing trusted identity pin for member {uid}"))
                })?;
        let root_sig = decode_canonical_base64(&pin.signing_public_key)
            .ok_or_else(|| SyncError::crypto("pinned signingPublicKey invalid base64"))?;
        let root_rec = decode_canonical_base64(&pin.encapsulation_public_key)
            .ok_or_else(|| SyncError::crypto("pinned encapsulationPublicKey invalid base64"))?;
        let synced = read_device_chain(
            storage,
            client,
            Some(organization_id),
            uid,
            &root_sig,
            &root_rec,
            now_iso,
        )
        .map_err(|err| of_devices(uid, err))?;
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

pub(super) fn load_group_summary<S, H, K>(
    storage: &mut S,
    client: &mut AdminHttpClient<'_, H, K>,
    trust: &ResolvedRotationTrust,
    read: &GroupSummaryRead<'_>,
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
            organization_id: read.organization_id.as_str(),
            principal_type: "group",
            principal_id: read.group_id.as_str(),
            pinned_state_hash: read.pinned_state_hash.map(StateHash::as_str),
            signers: &trust.policy_signers,
            external_authority: read.external_authority,
            expected_references: &[],
            now_iso: read.now_iso,
            now_epoch_ms: read.now_epoch_ms,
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

#[cfg(test)]
#[allow(clippy::unwrap_used)]
mod tests {
    use tearleads_client::schema::ensure_all_client_tables;
    use tearleads_sqlite::NativeSqliteConnection;

    use super::*;
    use crate::sync::device_chain::sync_user_device_chain;
    use crate::sync::tests::sync_container_test_helpers::{DynamicMockHttp, authed_mock_client};
    use crate::sync::tests::sync_device_chain_tests::{
        build_device_chain_fixture, pin_fixture_root_identity,
    };
    use crate::sync::tests::sync_transport_tests::json_resp;
    use crate::test_support::FixedClock;

    #[test]
    fn remove_target_purges_policy_writer_and_chain_history_trust() {
        let mut db = NativeSqliteConnection::open_memory().unwrap();
        ensure_all_client_tables(&mut db, 1).unwrap();
        let dana = build_device_chain_fixture();
        pin_fixture_root_identity(&mut db, &dana);
        let body = serde_json::json!({
            "head": { "userId": dana.user_id, "version": 1, "stateHash": dana.hash1 },
            "links": [dana.link1],
        });
        let mut http = DynamicMockHttp::new(move |_: &tearleads_client::ports::HttpRequest| {
            json_resp(200, &body)
        });
        let clock = FixedClock(1_780_358_400_000);
        let synced = sync_user_device_chain(
            &mut db,
            &mut authed_mock_client(&mut http, &clock),
            SyncUserDeviceChainParams {
                user_id: dana.user_id,
                root_signing_public_key: &dana.root_sign_pk,
                root_recovery_public_key: &dana.root_rec_pk,
                starting_chain: None,
                now_iso: "2026-06-02T00:00:00.000Z",
            },
        )
        .unwrap();

        let mut trust = ResolvedRotationTrust::new();
        trust
            .register_verified_user_chain(dana.user_id, &dana.root_sign_pk, &synced)
            .unwrap();
        trust.add_policy_signer("other-user", "fp-other", vec![1, 2, 3]);

        assert!(trust.member_targets.contains_key(dana.user_id));
        assert!(trust.user_targets.contains_key(dana.user_id));
        assert!(
            trust
                .policy_signers
                .iter()
                .any(|s| s.user_id == dana.user_id)
        );
        assert!(
            trust
                .writer_signers
                .iter()
                .any(|(id, _)| id.writer_user_id == dana.user_id)
        );
        assert!(trust.user_chain_histories.contains_key(dana.user_id));

        trust.remove_target(dana.user_id);

        assert!(!trust.member_targets.contains_key(dana.user_id));
        assert!(!trust.user_targets.contains_key(dana.user_id));
        assert!(
            !trust
                .policy_signers
                .iter()
                .any(|s| s.user_id == dana.user_id),
            "refused user remained in policy_signers"
        );
        assert!(
            !trust
                .writer_signers
                .iter()
                .any(|(id, _)| id.writer_user_id == dana.user_id),
            "refused user remained in writer_signers"
        );
        assert!(
            !trust.user_chain_histories.contains_key(dana.user_id),
            "refused user remained in user_chain_histories"
        );
        assert!(
            trust
                .policy_signers
                .iter()
                .any(|s| s.user_id == "other-user")
        );
    }
}
