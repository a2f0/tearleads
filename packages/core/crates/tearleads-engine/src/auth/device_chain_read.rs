//! Verified user device-chain snapshot reading (`GET /auth/device-states/{userId}`),
//! self-pinning root identity, and `PUT /auth/device-state` commit verification.

use serde_json::Value;
use tearleads_client::ports::{ClockPort, HttpPort, StoragePort};
use tearleads_client::repos::identity_pins::UserDeviceChainCheckpoint;
use tearleads_core::keying::base64::decode_canonical_base64;
use tearleads_core::keying::device::chain::{ChainMode, ChainRun, RootIdentity};
use tearleads_core::keying::device::progress::{ChainDevice, HeldSigningKey, UserDeviceChain};
use tearleads_core::keying::device::state::UserDeviceState;
use tearleads_core::keying::{Obligations, read_artifact};

use super::device_chain_pins::RootPinPolicy;
pub use super::device_chain_pins::self_pin_root_identity;
use super::device_chain_read_step::DeviceChainReadStep;

use super::device_keys::{AuthoredDeviceStateBundle, DevicePublicKeys, PreviousChainContext};
use super::req_str;
use crate::sync::http::SyncHttpClient;
use crate::sync::verified_read::run_verified_read;
use crate::sync::{SyncError, artifact_from_json, f64_to_u64, hex_lower, verify_obligations};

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
    pub device_public_keys: tearleads_core::canonical::StringMap<DevicePublicKeys>,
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
        &DeviceChainReadTarget {
            user_id,
            root_signing_public_key,
            root_recovery_public_key,
        },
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
        &DeviceChainReadTarget {
            user_id,
            root_signing_public_key,
            root_recovery_public_key,
        },
        now_iso,
        RootPinPolicy::AllowUnpinnedForPairing,
        false,
    )
}

struct DeviceChainReadTarget<'a> {
    user_id: &'a str,
    root_signing_public_key: &'a [u8],
    root_recovery_public_key: &'a [u8],
}

fn fetch_optional_verified_device_chain_inner<S, H, K>(
    storage: &mut S,
    client: &mut SyncHttpClient<'_, H, K>,
    target: &DeviceChainReadTarget<'_>,
    now_iso: &str,
    pin_policy: RootPinPolicy,
    persist_checkpoint: bool,
) -> Result<Option<VerifiedDeviceChainSnapshot>, SyncError>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
{
    let mut step = DeviceChainReadStep::new(
        target.user_id,
        target.root_signing_public_key,
        target.root_recovery_public_key,
        pin_policy,
        persist_checkpoint,
    );
    run_verified_read(&mut step, storage, client, now_iso)
}

pub(super) fn build_verified_snapshot(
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
        return Err(SyncError::protocol(
            "verified device chain head key_epoch must be >= 1",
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

pub(super) fn verify_device_chain_links(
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
    // `sync/trust/device_chain.rs` and `settleKeyingOutcome`) before surfacing any
    // structural/transition refusal recorded on a later link.
    verify_obligations(&obligations)?;
    if let Some(err) = advance_err {
        return Err(err);
    }
    Ok(run.finish()?)
}

fn index_chain_devices(
    added_devices: &[tearleads_core::keying::device::progress::AddedDevice],
) -> Result<
    (
        Vec<ChainDevice>,
        tearleads_core::canonical::StringMap<DevicePublicKeys>,
    ),
    SyncError,
> {
    let mut device_public_keys = tearleads_core::canonical::StringMap::new();
    let mut devices = Vec::with_capacity(added_devices.len());
    for added in added_devices {
        let sign_pk = decode_canonical_base64(&added.signing_public_key).ok_or_else(|| {
            SyncError::crypto("verified device signing_public_key invalid base64")
        })?;
        let enc_pk = decode_canonical_base64(&added.encapsulation_public_key).ok_or_else(|| {
            SyncError::crypto("verified device encapsulation_public_key invalid base64")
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
pub fn commit_device_state_bundle<S, H, K>(
    storage: &mut S,
    client: &mut SyncHttpClient<'_, H, K>,
    authored: &AuthoredDeviceStateBundle,
) -> Result<(), SyncError>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
{
    let resp = client.put_json_verified(
        storage,
        "/auth/device-state",
        Some(&authored.bundle_json),
        true,
    )?;
    let head = resp
        .get("head")
        .ok_or_else(|| SyncError::protocol("PUT /auth/device-state missing head"))?;
    let resp_uid = req_str(head, "userId", "device-state head")?;
    let resp_hash = req_str(head, "stateHash", "device-state head")?;
    let resp_ver = head
        .get("version")
        .and_then(Value::as_u64)
        .ok_or_else(|| SyncError::protocol("device-state head missing version"))?;
    if resp_uid != authored.head_state.user_id
        || resp_ver != u64::from(authored.version)
        || resp_hash != authored.state_hash
    {
        return Err(SyncError::protocol(
            "PUT /auth/device-state returned head that disagreed with authored state",
        ));
    }
    Ok(())
}
