//! Verified user device-chain snapshot reading (`GET /auth/device-states/{userId}`),
//! self-pinning root identity, and `PUT /auth/device-state` commit verification.

use std::collections::BTreeMap;

use serde_json::Value;
use tearleads_client::ports::{ClockPort, HttpPort, StoragePort};
use tearleads_client::repos::RepoError;
use tearleads_client::repos::device_enrollments::{DeviceEnrollmentStatus, UserDeviceEnrollment};
use tearleads_client::repos::identity_pins::{
    IdentityPinProvenance, TrustedUserIdentityPin, UserDeviceChainCheckpoint,
    advance_user_device_chain_checkpoint, get_user_device_chain_checkpoint,
    upsert_trusted_user_identity_pin,
};
use tearleads_core::hash::sha256_bytes;
use tearleads_core::keying::base64::{decode_canonical_base64, encode_canonical_base64};
use tearleads_core::keying::device::chain::{ChainMode, ChainRun, RootIdentity};
use tearleads_core::keying::device::progress::{ChainDevice, HeldSigningKey, UserDeviceChain};
use tearleads_core::keying::device::state::UserDeviceState;
use tearleads_core::keying::{Obligations, read_artifact};
use tearleads_core::pqc::{
    ML_DSA87_PUBLIC_KEY_BYTES, ML_KEM1024_PUBLIC_KEY_BYTES, ml_kem1024_is_valid_public_key,
};
use zeroize::Zeroizing;

use super::device_keys::{
    AuthoredDeviceStateBundle, DevicePublicKeys, GeneratedDeviceKeys, PreviousChainContext,
    encode_key_epoch_secrets,
};
use super::req_str;
use crate::sync::device_chain::{MAX_DEVICE_CHAIN_PAGES, USER_DEVICE_CHAIN_PAGE_LIMIT};
use crate::sync::http::SyncHttpClient;
use crate::sync::{
    SyncError, artifact_from_json, f64_to_u64, hex_lower, validate_path_segment, verify_obligations,
};

/// Verified user device chain snapshot including the full head [`UserDeviceState`]
/// and every device's verified public keys (recovered from `addedDeviceKeys`).
#[derive(Debug, Clone)]
pub struct VerifiedDeviceChainSnapshot {
    /// Verified user device chain at the latest head.
    pub chain: UserDeviceChain,
    /// Verified head state (carries active entries with sealed labels/descriptors).
    pub head_state: UserDeviceState,
    /// Ordered 64-hex state hashes for versions `1..=head_version`.
    pub state_hashes: Vec<String>,
    /// Verified public keys for every device ever added in the chain.
    pub device_public_keys: BTreeMap<String, DevicePublicKeys>,
    /// Persisted monotonic `user_device_chain_checkpoints` pin.
    pub checkpoint: UserDeviceChainCheckpoint,
}

impl VerifiedDeviceChainSnapshot {
    /// Borrows this snapshot as [`PreviousChainContext`] for authoring a transition.
    #[must_use]
    pub fn as_previous_context(&self) -> PreviousChainContext<'_> {
        PreviousChainContext {
            chain: &self.chain,
            head_state: &self.head_state,
            device_public_keys: &self.device_public_keys,
        }
    }
}

/// Validates root ML-DSA-87 + ML-KEM-1024 public keys and upserts a
/// [`IdentityPinProvenance::SelfPin`] row in `trusted_user_identity_pins`.
///
/// # Errors
/// Returns [`SyncError`] on invalid key lengths/encoding or pin equivocation.
pub fn self_pin_root_identity<S: StoragePort + ?Sized>(
    storage: &mut S,
    api_origin: &str,
    user_id: &str,
    root_signing_public_key: &[u8],
    root_recovery_public_key: &[u8],
    now_iso: &str,
) -> Result<TrustedUserIdentityPin, SyncError> {
    if root_signing_public_key.len() != ML_DSA87_PUBLIC_KEY_BYTES {
        return Err(SyncError::Crypto(format!(
            "root signing public key must be {ML_DSA87_PUBLIC_KEY_BYTES} bytes"
        )));
    }
    if root_recovery_public_key.len() != ML_KEM1024_PUBLIC_KEY_BYTES
        || !ml_kem1024_is_valid_public_key(root_recovery_public_key)
    {
        return Err(SyncError::Crypto(
            "root recovery public key is not a valid ML-KEM-1024 public key".to_owned(),
        ));
    }
    let pin = TrustedUserIdentityPin {
        identity_trust_domain: api_origin.to_owned(),
        user_id: user_id.to_owned(),
        format_version: 1,
        signing_suite: "ML-DSA-87".to_owned(),
        signing_public_key: encode_canonical_base64(root_signing_public_key),
        signing_key_fingerprint: hex_lower(&sha256_bytes(root_signing_public_key)),
        encapsulation_suite: "ML-KEM-1024".to_owned(),
        encapsulation_public_key: encode_canonical_base64(root_recovery_public_key),
        encapsulation_key_fingerprint: hex_lower(&sha256_bytes(root_recovery_public_key)),
        first_seen_at: now_iso.to_owned(),
        provenance: IdentityPinProvenance::SelfPin,
    };
    Ok(upsert_trusted_user_identity_pin(storage, &pin)?)
}

/// Fetches and verifies the full device chain from `GET /auth/device-states/{userId}`,
/// returning `Ok(None)` when the user has not yet committed genesis (refusing an
/// empty chain if a local checkpoint already exists).
///
/// # Errors
/// Returns [`SyncError`] on HTTP failure, signature/keying refusal, rollback,
/// or equivocation against `user_device_chain_checkpoints`.
pub fn fetch_optional_verified_device_chain<S, H, K>(
    storage: &mut S,
    client: &mut SyncHttpClient<'_, H, K>,
    user_id: &str,
    root_signing_public_key: &[u8],
    root_recovery_public_key: &[u8],
    now_iso: &str,
) -> Result<Option<VerifiedDeviceChainSnapshot>, SyncError>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
{
    validate_path_segment(user_id, "userId")?;
    let root_signing_fp = hex_lower(&sha256_bytes(root_signing_public_key));
    let root_recovery_fp = hex_lower(&sha256_bytes(root_recovery_public_key));
    let stored_cp = get_user_device_chain_checkpoint(
        storage,
        client.api_origin(),
        user_id,
        &root_signing_fp,
        &root_recovery_fp,
    )?;

    let fetched = fetch_all_chain_links(client, user_id)?;
    if fetched.links.is_empty() {
        if let Some(cp) = stored_cp {
            return Err(RepoError::RollbackDetected {
                scope: format!("user_device_chain:{}/{user_id}", client.api_origin()),
                stored_version: cp.version,
                candidate_version: 0,
            }
            .into());
        }
        if fetched.head_version.is_some() || fetched.head_state_hash.is_some() {
            return Err(SyncError::Protocol(
                "device-states returned non-null head with empty links array".to_owned(),
            ));
        }
        return Ok(None);
    }

    let identity = RootIdentity::new(user_id, root_signing_public_key, root_recovery_public_key);
    let mut run = ChainRun::start(&identity, None, ChainMode::Chain)?;
    let mut obligations = Obligations::new();
    for link in &fetched.links {
        let art = artifact_from_json(link)?;
        read_artifact(Some(&art), "link", |v| run.advance(v, &mut obligations))??;
    }
    verify_obligations(&obligations)?;
    let advance = run.finish()?;
    let head_state = advance.head.clone().ok_or_else(|| {
        SyncError::Protocol("verified non-empty device chain missing head state".to_owned())
    })?;
    let head_hash = advance
        .state_hashes
        .last()
        .map(|h| hex_lower(h))
        .ok_or_else(|| SyncError::Protocol("verified chain missing head state hash".to_owned()))?;
    let head_version = f64_to_u64(head_state.version)?;
    let head_version_sql = i64::try_from(head_version)
        .map_err(|_| SyncError::Protocol("device chain head version exceeds i64".to_owned()))?;

    verify_server_head_agreement(
        fetched.head_version,
        fetched.head_state_hash.as_deref(),
        head_version,
        &head_hash,
    )?;

    verify_against_stored_checkpoint(
        client.api_origin(),
        user_id,
        stored_cp.as_ref(),
        head_version_sql,
        &advance.state_hashes,
    )?;

    let (devices, device_public_keys) = index_chain_devices(&advance.added_devices)?;
    let key_epoch_fingerprints = advance
        .opened_key_epochs
        .iter()
        .map(|e| e.user_encryption_key_fingerprint.clone())
        .collect();
    let chain = UserDeviceChain {
        user_id: user_id.to_owned(),
        root_signing_key_fingerprint: root_signing_fp.clone(),
        root_recovery_key_fingerprint: root_recovery_fp.clone(),
        head_version: head_state.version,
        head_key_epoch: head_state.key_epoch,
        head_user_encryption_key_fingerprint: head_state.user_encryption_key_fingerprint.clone(),
        head_state_hash: Some(head_hash.clone()),
        devices,
        key_epoch_fingerprints,
    };
    let checkpoint = advance_user_device_chain_checkpoint(
        storage,
        &UserDeviceChainCheckpoint {
            identity_trust_domain: client.api_origin().to_owned(),
            user_id: user_id.to_owned(),
            root_signing_key_fingerprint: root_signing_fp,
            root_recovery_key_fingerprint: root_recovery_fp,
            version: head_version_sql,
            state_hash: head_hash,
            updated_at: now_iso.to_owned(),
        },
    )?;

    let state_hashes: Vec<String> = advance.state_hashes.iter().map(|h| hex_lower(h)).collect();
    Ok(Some(VerifiedDeviceChainSnapshot {
        chain,
        head_state,
        state_hashes,
        device_public_keys,
        checkpoint,
    }))
}

fn verify_server_head_agreement(
    server_head_version: Option<u64>,
    server_head_hash: Option<&str>,
    head_version: u64,
    head_hash: &str,
) -> Result<(), SyncError> {
    if let Some(sv) = server_head_version
        && sv != head_version
    {
        return Err(SyncError::Protocol(format!(
            "device-states server head version {sv} disagreed with verified {head_version}"
        )));
    }
    if let Some(sh) = server_head_hash
        && sh != head_hash
    {
        return Err(SyncError::Protocol(
            "device-states server head stateHash disagreed with verified head hash".to_owned(),
        ));
    }
    Ok(())
}

fn index_chain_devices(
    added_devices: &[tearleads_core::keying::device::progress::AddedDevice],
) -> Result<(Vec<ChainDevice>, BTreeMap<String, DevicePublicKeys>), SyncError> {
    let mut device_public_keys = BTreeMap::new();
    let mut devices = Vec::with_capacity(added_devices.len());
    for added in added_devices {
        let sign_pk = decode_canonical_base64(&added.signing_public_key).ok_or_else(|| {
            SyncError::Crypto("verified device signing_public_key invalid base64".to_owned())
        })?;
        let enc_pk = decode_canonical_base64(&added.encapsulation_public_key).ok_or_else(|| {
            SyncError::Crypto("verified device encapsulation_public_key invalid base64".to_owned())
        })?;
        device_public_keys.insert(
            added.device_id.clone(),
            DevicePublicKeys {
                signing_public_key: sign_pk.clone(),
                encapsulation_public_key: enc_pk,
            },
        );
        devices.push(ChainDevice {
            device_id: added.device_id.clone(),
            signing_key_fingerprint: added.signing_key_fingerprint.clone(),
            encapsulation_key_fingerprint: added.encapsulation_key_fingerprint.clone(),
            added_at: added.added_at.clone(),
            active: added.removed_version.is_none(),
            signing_public_key: HeldSigningKey::Bytes(sign_pk),
        });
    }
    Ok((devices, device_public_keys))
}

/// Submits an authored [`AuthoredDeviceStateBundle`] to `PUT /auth/device-state`
/// and verifies the server's returned `{ head: { userId, version, stateHash } }`.
///
/// # Errors
/// Returns [`SyncError`] on HTTP error (including `409 user_device_state_conflict`)
/// or response head mismatch.
pub fn commit_device_state_bundle<H, K>(
    client: &mut SyncHttpClient<'_, H, K>,
    authored: &AuthoredDeviceStateBundle,
) -> Result<(), SyncError>
where
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
{
    let resp = client.put_json("/auth/device-state", &authored.bundle_json, true)?;
    let head = resp
        .get("head")
        .ok_or_else(|| SyncError::Protocol("PUT /auth/device-state missing head".to_owned()))?;
    let resp_uid = req_str(head, "userId", "device-state head")?;
    let resp_hash = req_str(head, "stateHash", "device-state head")?;
    let resp_ver = head
        .get("version")
        .and_then(Value::as_u64)
        .ok_or_else(|| SyncError::Protocol("device-state head missing version".to_owned()))?;
    if resp_uid != authored.head_state.user_id
        || resp_ver != u64::from(authored.version)
        || resp_hash != authored.state_hash
    {
        return Err(SyncError::Protocol(
            "PUT /auth/device-state returned head that disagreed with authored state".to_owned(),
        ));
    }
    Ok(())
}

fn verify_against_stored_checkpoint(
    api_origin: &str,
    user_id: &str,
    stored_cp: Option<&UserDeviceChainCheckpoint>,
    head_ver_i64: i64,
    state_hashes: &[[u8; 32]],
) -> Result<(), SyncError> {
    let Some(cp) = stored_cp else {
        return Ok(());
    };
    let scope = format!("user_device_chain:{api_origin}/{user_id}");
    if head_ver_i64 < cp.version {
        return Err(RepoError::RollbackDetected {
            scope,
            stored_version: cp.version,
            candidate_version: head_ver_i64,
        }
        .into());
    }
    let cp_idx = usize::try_from(cp.version - 1).map_err(|_| {
        SyncError::Protocol("stored device chain checkpoint version invalid".to_owned())
    })?;
    let observed = state_hashes.get(cp_idx).map(|h| hex_lower(h));
    if observed.as_deref() != Some(cp.state_hash.as_str()) {
        return Err(RepoError::EquivocationDetected {
            scope,
            detail: format!(
                "device chain at version {} forked from stored checkpoint",
                cp.version
            ),
        }
        .into());
    }
    Ok(())
}

struct FetchedDeviceChainLinks {
    links: Vec<Value>,
    head_version: Option<u64>,
    head_state_hash: Option<String>,
}

fn fetch_all_chain_links<H: HttpPort + ?Sized, K: ClockPort + ?Sized>(
    client: &mut SyncHttpClient<'_, H, K>,
    user_id: &str,
) -> Result<FetchedDeviceChainLinks, SyncError> {
    let mut all_links = Vec::new();
    let mut after_version: u64 = 0;
    let mut server_head_ver: Option<u64> = None;
    let mut server_head_hash: Option<String> = None;
    let mut reached_end = false;
    for _ in 0..MAX_DEVICE_CHAIN_PAGES {
        let path = if after_version > 0 {
            format!("/auth/device-states/{user_id}?afterVersion={after_version}")
        } else {
            format!("/auth/device-states/{user_id}")
        };
        let resp = client.get_json(&path, true)?;
        let head = resp.get("head").and_then(Value::as_object);
        server_head_ver = head.and_then(|h| h.get("version")).and_then(Value::as_u64);
        server_head_hash = head
            .and_then(|h| h.get("stateHash"))
            .and_then(Value::as_str)
            .map(str::to_owned);
        let links = resp.get("links").and_then(Value::as_array).ok_or_else(|| {
            SyncError::Protocol("device-states response missing links array".to_owned())
        })?;
        if links.is_empty() {
            reached_end = true;
            break;
        }
        let mut last_ver = after_version;
        for link in links {
            let ver = link
                .get("state")
                .and_then(|s| s.get("version"))
                .and_then(Value::as_u64)
                .ok_or_else(|| {
                    SyncError::Protocol("device-states link missing state.version".to_owned())
                })?;
            if ver <= last_ver {
                return Err(SyncError::Protocol(
                    "device-states links did not advance strictly in version order".to_owned(),
                ));
            }
            last_ver = ver;
            all_links.push(link.clone());
        }
        after_version = last_ver;
        if server_head_ver.is_some_and(|hv| after_version >= hv)
            || links.len() < USER_DEVICE_CHAIN_PAGE_LIMIT
        {
            reached_end = true;
            break;
        }
    }
    if !reached_end {
        return Err(SyncError::Protocol(format!(
            "device-states pagination exceeded {MAX_DEVICE_CHAIN_PAGES} pages"
        )));
    }
    Ok(FetchedDeviceChainLinks {
        links: all_links,
        head_version: server_head_ver,
        head_state_hash: server_head_hash,
    })
}

#[allow(clippy::too_many_arguments)]
pub(crate) fn build_enrollment_row(
    api_origin: &str,
    user_id: &str,
    status: DeviceEnrollmentStatus,
    keys: &GeneratedDeviceKeys,
    secrets: &[[u8; 32]],
    chain_version: i64,
    chain_state_hash: &str,
    now_iso: &str,
) -> Result<UserDeviceEnrollment, SyncError> {
    Ok(UserDeviceEnrollment {
        identity_trust_domain: api_origin.to_owned(),
        user_id: user_id.to_owned(),
        status,
        device_id: keys.device_id.clone(),
        signing_public_key: encode_canonical_base64(&keys.signing_public_key),
        signing_private_key: encode_canonical_base64(&keys.signing_secret_key),
        encapsulation_public_key: encode_canonical_base64(&keys.encapsulation_public_key),
        encapsulation_secret_key: encode_canonical_base64(&keys.encapsulation_secret_key),
        key_epoch_secrets: encode_key_epoch_secrets(secrets)?,
        chain_version,
        chain_state_hash: chain_state_hash.to_owned(),
        updated_at: now_iso.to_owned(),
    })
}

pub(crate) fn decode_enrollment_keys(
    row: &UserDeviceEnrollment,
) -> Result<GeneratedDeviceKeys, SyncError> {
    let dec = |val: &str, label: &str| {
        decode_canonical_base64(val).ok_or_else(|| {
            SyncError::Crypto(format!("stored device enrollment {label} invalid base64"))
        })
    };
    Ok(GeneratedDeviceKeys {
        device_id: row.device_id.clone(),
        signing_public_key: dec(&row.signing_public_key, "signing_public_key")?,
        signing_secret_key: Zeroizing::new(dec(&row.signing_private_key, "signing_private_key")?),
        encapsulation_public_key: dec(&row.encapsulation_public_key, "encapsulation_public_key")?,
        encapsulation_secret_key: Zeroizing::new(dec(
            &row.encapsulation_secret_key,
            "encapsulation_secret_key",
        )?),
    })
}
