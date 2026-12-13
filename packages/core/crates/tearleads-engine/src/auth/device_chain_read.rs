//! Verified user device-chain snapshot reading (`GET /auth/device-states/{userId}`),
//! self-pinning root identity, and `PUT /auth/device-state` commit verification.

use std::collections::BTreeMap;

use serde_json::Value;
use tearleads_client::ports::{ClockPort, HttpPort, StoragePort};
use tearleads_client::repos::RepoError;
use tearleads_client::repos::identity_pins::{
    UserDeviceChainCheckpoint, advance_user_device_chain_checkpoint,
    get_user_device_chain_checkpoint,
};
use tearleads_core::hash::sha256_bytes;
use tearleads_core::keying::base64::decode_canonical_base64;
use tearleads_core::keying::device::chain::{ChainMode, ChainRun, RootIdentity};
use tearleads_core::keying::device::progress::{ChainDevice, HeldSigningKey, UserDeviceChain};
use tearleads_core::keying::device::state::UserDeviceState;
use tearleads_core::keying::{Obligations, read_artifact};

pub use super::device_chain_pins::self_pin_root_identity;
use super::device_chain_pins::{
    RootPinPolicy, verify_against_stored_checkpoint, verify_root_identity_pin,
    verify_server_head_agreement,
};

use super::device_keys::{AuthoredDeviceStateBundle, DevicePublicKeys, PreviousChainContext};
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
    /// Positive verified user key epoch at the chain head (`>= 1`).
    pub head_key_epoch: u64,
    /// Canonical base64 ML-KEM-1024 public key for `head_key_epoch`, proven
    /// against `head_state.user_encryption_key_fingerprint`.
    pub head_user_encryption_public_key: String,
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

/// Fetches and verifies the full device chain from `GET /auth/device-states/{userId}`,
/// returning `Ok(None)` when the user has not yet committed genesis (refusing an
/// empty chain if a local checkpoint already exists).
///
/// The supplied root public keys must match an existing
/// `trusted_user_identity_pins` row for `(api_origin, user_id)` (established via
/// [`self_pin_root_identity`]); unpinned or mismatched calls fail closed so
/// rollback and equivocation protection cannot be silently reset.
///
/// # Errors
/// Returns [`SyncError`] on missing/conflicting root identity pin, HTTP failure,
/// signature/keying refusal, rollback, or equivocation against
/// `user_device_chain_checkpoints`.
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
    fetch_optional_verified_device_chain_inner(
        storage,
        client,
        user_id,
        root_signing_public_key,
        root_recovery_public_key,
        now_iso,
        RootPinPolicy::RequirePinned,
        true,
    )
}

/// Fetches and cryptographically verifies the user's device chain against any
/// stored `user_device_chain_checkpoints` row WITHOUT mutating SQLite, so
/// `finish_device_pairing` can verify chain membership and unwrap user keys
/// before committing the root pin, checkpoint, and enrollment atomically in a
/// single `SAVEPOINT`. If a `trusted_user_identity_pins` row already exists for
/// `(api_origin, user_id)`, the supplied root keys must still match it.
pub(crate) fn fetch_optional_verified_device_chain_unpersisted<S, H, K>(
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
    fetch_optional_verified_device_chain_inner(
        storage,
        client,
        user_id,
        root_signing_public_key,
        root_recovery_public_key,
        now_iso,
        RootPinPolicy::AllowUnpinnedForPairing,
        false,
    )
}

#[allow(clippy::too_many_arguments)]
fn fetch_optional_verified_device_chain_inner<S, H, K>(
    storage: &mut S,
    client: &mut SyncHttpClient<'_, H, K>,
    user_id: &str,
    root_signing_public_key: &[u8],
    root_recovery_public_key: &[u8],
    now_iso: &str,
    pin_policy: RootPinPolicy,
    persist_checkpoint: bool,
) -> Result<Option<VerifiedDeviceChainSnapshot>, SyncError>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
{
    validate_path_segment(user_id, "userId")?;
    let root_signing_fp = hex_lower(&sha256_bytes(root_signing_public_key));
    let root_recovery_fp = hex_lower(&sha256_bytes(root_recovery_public_key));
    verify_root_identity_pin(
        storage,
        client.api_origin(),
        user_id,
        &root_signing_fp,
        &root_recovery_fp,
        pin_policy,
    )?;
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

    let advance = verify_device_chain_links(
        user_id,
        root_signing_public_key,
        root_recovery_public_key,
        &fetched.links,
    )?;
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

    let candidate_checkpoint = UserDeviceChainCheckpoint {
        identity_trust_domain: client.api_origin().to_owned(),
        user_id: user_id.to_owned(),
        root_signing_key_fingerprint: root_signing_fp,
        root_recovery_key_fingerprint: root_recovery_fp,
        version: head_version_sql,
        state_hash: head_hash,
        updated_at: now_iso.to_owned(),
    };
    let checkpoint = if persist_checkpoint {
        advance_user_device_chain_checkpoint(storage, &candidate_checkpoint)?
    } else {
        candidate_checkpoint
    };
    Ok(Some(build_verified_snapshot(
        user_id, head_state, &advance, checkpoint,
    )?))
}

fn build_verified_snapshot(
    user_id: &str,
    head_state: UserDeviceState,
    advance: &tearleads_core::keying::device::progress::ChainAdvance,
    checkpoint: UserDeviceChainCheckpoint,
) -> Result<VerifiedDeviceChainSnapshot, SyncError> {
    let (devices, device_public_keys) = index_chain_devices(&advance.added_devices)?;
    let key_epoch_fingerprints = advance
        .opened_key_epochs
        .iter()
        .map(|e| e.user_encryption_key_fingerprint.clone())
        .collect();
    let chain = UserDeviceChain {
        user_id: user_id.to_owned(),
        root_signing_key_fingerprint: checkpoint.root_signing_key_fingerprint.clone(),
        root_recovery_key_fingerprint: checkpoint.root_recovery_key_fingerprint.clone(),
        head_version: head_state.version,
        head_key_epoch: head_state.key_epoch,
        head_user_encryption_key_fingerprint: head_state.user_encryption_key_fingerprint.clone(),
        head_state_hash: Some(checkpoint.state_hash.clone()),
        devices,
        key_epoch_fingerprints,
    };
    let head_key_epoch = f64_to_u64(head_state.key_epoch)?;
    if head_key_epoch == 0 {
        return Err(SyncError::Protocol(
            "verified device chain head key_epoch must be >= 1".to_owned(),
        ));
    }
    let head_user_encryption_public_key = advance
        .opened_key_epochs
        .iter()
        .rev()
        .find(|e| {
            e.user_encryption_key_fingerprint == head_state.user_encryption_key_fingerprint
                && f64_to_u64(e.key_epoch).ok() == Some(head_key_epoch)
        })
        .map(|e| e.user_encryption_public_key.clone())
        .ok_or_else(|| {
            SyncError::Protocol(
                "verified device chain missing opened key epoch for head user encryption key"
                    .to_owned(),
            )
        })?;
    let state_hashes: Vec<String> = advance.state_hashes.iter().map(|h| hex_lower(h)).collect();
    Ok(VerifiedDeviceChainSnapshot {
        chain,
        head_state,
        head_key_epoch,
        head_user_encryption_public_key,
        state_hashes,
        device_public_keys,
        checkpoint,
    })
}

fn verify_device_chain_links(
    user_id: &str,
    root_signing_public_key: &[u8],
    root_recovery_public_key: &[u8],
    links: &[Value],
) -> Result<tearleads_core::keying::device::progress::ChainAdvance, SyncError> {
    let identity = RootIdentity::new(user_id, root_signing_public_key, root_recovery_public_key);
    let mut run = ChainRun::start(&identity, None, ChainMode::Chain)?;
    let mut obligations = Obligations::new();
    let mut advance_err: Option<SyncError> = None;
    for link in links {
        let art = match artifact_from_json(link) {
            Ok(a) => a,
            Err(err) => {
                advance_err = Some(err);
                break;
            }
        };
        let step_res = match read_artifact(Some(&art), "link", |v| run.advance(v, &mut obligations))
        {
            Ok(r) => r,
            Err(err) => {
                advance_err = Some(err.into());
                break;
            }
        };
        if let Err(err) = step_res {
            advance_err = Some(err.into());
            break;
        }
    }
    // Always settle ML-DSA-87 signature obligations FIRST (matching
    // `sync/device_chain.rs` and `settleKeyingOutcome`) before surfacing any
    // structural/transition refusal recorded on a later link.
    verify_obligations(&obligations)?;
    if let Some(err) = advance_err {
        return Err(err);
    }
    Ok(run.finish()?)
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

/// Mirrors `sync/device_chain.rs::fetch_device_chain_pages` (`sync/` is kept
/// untouched in this PR to avoid cross-PR overlap; consolidate once Wave 3 lands).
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
        if let Some(head_uid) = head.and_then(|h| h.get("userId")).and_then(Value::as_str)
            && head_uid != user_id
        {
            return Err(SyncError::Protocol(format!(
                "device-states server head userId {head_uid} disagreed with requested {user_id}"
            )));
        }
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
