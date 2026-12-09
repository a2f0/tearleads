//! User device-chain synchronization (`GET /auth/device-states/{userId}`),
//! cryptographic verification via [`tearleads_core::keying::device::chain::ChainRun`]
//! + ML-DSA-87 obligations, monotonic anti-rollback checkpointing in
//! `user_device_chain_checkpoints`, and own-device key-epoch recovery
//! (`GET /auth/device-state/keys`).

use std::collections::BTreeMap;

use serde_json::Value;
use tearleads_client::ports::{BulkCryptoPort, ClockPort, HttpPort, StoragePort};
use tearleads_client::repos::identity_pins::{
    UserDeviceChainCheckpoint, advance_user_device_chain_checkpoint,
    get_user_device_chain_checkpoint,
};
use tearleads_core::envelope::dek::{WrappedDekRef, unwrap_dek};
use tearleads_core::hash::sha256_bytes;
use tearleads_core::keying::base64::decode_canonical_base64;
use tearleads_core::keying::device::chain::{ChainMode, ChainRun, RootIdentity};
use tearleads_core::keying::device::progress::{
    ChainAdvance, ChainDevice, HeldSigningKey, UserDeviceChain,
};
use tearleads_core::keying::{Obligations, read_artifact};
use zeroize::Zeroizing;

use super::crypto::{
    SealedUserKeyringWire, compute_user_encryption_key_fingerprint, open_user_keyring,
};
use super::http::SyncHttpClient;
use super::{SyncError, artifact_from_json, hex_lower, verify_obligations};

/// Maximum links per server page (`USER_DEVICE_CHAIN_PAGE_LIMIT`).
pub const USER_DEVICE_CHAIN_PAGE_LIMIT: usize = 64;
/// Safety cap on pages read during one sync pass to avoid infinite server loops.
pub const MAX_DEVICE_CHAIN_PAGES: usize = 256;

/// Output of [`sync_user_device_chain`]: the verified chain plus every link's
/// state hash and the updated monotonic checkpoint.
#[derive(Debug, Clone)]
pub struct SyncedUserDeviceChain {
    /// Verified user device chain at the latest observed head.
    pub chain: UserDeviceChain,
    /// Cumulative advance from `starting_chain` (or genesis).
    pub advance: ChainAdvance,
    /// Persisted monotonic `user_device_chain_checkpoints` pin.
    pub checkpoint: UserDeviceChainCheckpoint,
}

/// Fetches, verifies, and checkpoints a user's device chain from
/// `GET /auth/device-states/{userId}?afterVersion=...` against their pinned
/// root identity keys (`UserDeviceChain.tla`, `DurableIdentityBinding.tla`).
///
/// Every link's ML-DSA-87 signature is verified before trusting any advance or
/// writing `user_device_chain_checkpoints`, and rollbacks or same-version
/// equivocation against the stored checkpoint are refused.
///
/// # Errors
/// Returns [`SyncError`] on HTTP failure, keying/signature refusal, rollback,
/// or equivocation.
#[allow(clippy::too_many_arguments)]
pub fn sync_user_device_chain<S, H, K>(
    storage: &mut S,
    client: &mut SyncHttpClient<'_, H, K>,
    user_id: &str,
    root_signing_public_key: &[u8],
    root_recovery_public_key: &[u8],
    starting_chain: Option<UserDeviceChain>,
    now_iso: &str,
) -> Result<SyncedUserDeviceChain, SyncError>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
{
    let root_signing_fp = hex_lower(&sha256_bytes(root_signing_public_key));
    let root_recovery_fp = hex_lower(&sha256_bytes(root_recovery_public_key));
    let stored_cp = get_user_device_chain_checkpoint(
        storage,
        client.api_origin(),
        user_id,
        &root_signing_fp,
        &root_recovery_fp,
    )?;

    let start_version = starting_chain
        .as_ref()
        .map_or(0, |c| f64_to_u64(c.head_version));
    let pages = fetch_device_chain_pages(client, user_id, start_version)?;
    let all_link_values = pages.links;
    let server_head_version = pages.server_head_version;
    let server_head_hash = pages.server_head_hash;

    let identity = RootIdentity::new(user_id, root_signing_public_key, root_recovery_public_key);
    let mut run = ChainRun::start(&identity, starting_chain.clone(), ChainMode::Chain)?;
    let mut obligations = Obligations::new();
    for link_val in &all_link_values {
        let artifact = artifact_from_json(link_val)?;
        let step_res = read_artifact(Some(&artifact), "link", |val| {
            run.advance(val, &mut obligations)
        })?;
        step_res?;
    }
    // Check EVERY ML-DSA-87 signature before finishing or trusting any advance.
    verify_obligations(&obligations)?;
    let advance = run.finish()?;

    let final_chain = apply_advance_to_chain(
        starting_chain,
        user_id,
        &root_signing_fp,
        &root_recovery_fp,
        &advance,
    )?;

    let head_ver_i64 = i64::try_from(f64_to_u64(final_chain.head_version)).map_err(|_| {
        SyncError::Protocol("device chain head version out of i64 range".to_owned())
    })?;
    let head_hash = final_chain.head_state_hash.clone().ok_or_else(|| {
        SyncError::Protocol("verified device chain missing head state hash".to_owned())
    })?;

    // If the server reported a head summary, it must agree with our verified chain head.
    if let Some(srv_ver) = server_head_version
        && i64::try_from(srv_ver).ok() != Some(head_ver_i64)
    {
        return Err(SyncError::Protocol(format!(
            "device-states server head version {srv_ver} disagreed with verified version {head_ver_i64}"
        )));
    }
    if let Some(srv_hash) = server_head_hash
        && srv_hash != head_hash
    {
        return Err(SyncError::Protocol(
            "device-states server head stateHash disagreed with verified head hash".to_owned(),
        ));
    }

    // Also reject server rollback against a stored checkpoint before advancing.
    if let Some(cp) = &stored_cp
        && head_ver_i64 < cp.version
    {
        return Err(tearleads_client::repos::RepoError::RollbackDetected {
            scope: format!("user_device_chain:{}/{user_id}", client.api_origin()),
            stored_version: cp.version,
            candidate_version: head_ver_i64,
        }
        .into());
    }

    let checkpoint = advance_user_device_chain_checkpoint(
        storage,
        &UserDeviceChainCheckpoint {
            identity_trust_domain: client.api_origin().to_owned(),
            user_id: user_id.to_owned(),
            root_signing_key_fingerprint: root_signing_fp,
            root_recovery_key_fingerprint: root_recovery_fp,
            version: head_ver_i64,
            state_hash: head_hash,
            updated_at: now_iso.to_owned(),
        },
    )?;

    Ok(SyncedUserDeviceChain {
        chain: final_chain,
        advance,
        checkpoint,
    })
}

/// Recovered user encryption epoch secrets (`epoch -> 32B secret`, zeroized on drop).
#[derive(Debug)]
pub struct RecoveredUserKeyEpochs {
    /// Head key epoch number (`>= 1`).
    pub head_key_epoch: u32,
    /// Map from `1..=head_key_epoch` to verified 32-byte epoch secret.
    pub secrets_by_epoch: BTreeMap<u32, Zeroizing<[u8; 32]>>,
}

/// Fetches `GET /auth/device-state/keys`, unwraps the caller's head key-epoch
/// secret with `device_encapsulation_secret_key` (ML-KEM-1024), opens any
/// `sealedUserKeyring` for predecessor epochs, and verifies every recovered
/// epoch's public key fingerprint against `verified_chain.key_epoch_fingerprints`.
///
/// # Errors
/// Returns [`SyncError`] on HTTP failure, head mismatch, ML-KEM unwrap failure,
/// keyring tampering, or fingerprint mismatch against the verified chain.
pub fn fetch_and_open_user_device_keys<H, K, C>(
    client: &mut SyncHttpClient<'_, H, K>,
    crypto: &C,
    verified_chain: &UserDeviceChain,
    device_encapsulation_secret_key: &[u8],
) -> Result<RecoveredUserKeyEpochs, SyncError>
where
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
    C: BulkCryptoPort + ?Sized,
{
    let resp = client.get_json("/auth/device-state/keys", true)?;
    let head = resp
        .get("head")
        .and_then(Value::as_object)
        .ok_or_else(|| SyncError::Protocol("device-state/keys response missing head".to_owned()))?;
    let head_hash = head
        .get("stateHash")
        .and_then(Value::as_str)
        .ok_or_else(|| {
            SyncError::Protocol("device-state/keys head missing stateHash".to_owned())
        })?;
    if verified_chain.head_state_hash.as_deref() != Some(head_hash) {
        return Err(SyncError::Protocol(
            "device-state/keys head does not match verified device chain head".to_owned(),
        ));
    }

    let decoded_entries = decode_key_envelopes(&resp)?;
    let refs: Vec<WrappedDekRef<'_>> = decoded_entries
        .iter()
        .map(|entry| WrappedDekRef {
            key_fingerprint: entry.key_fingerprint.as_str(),
            kem_ciphertext: entry.kem_ciphertext.as_slice(),
            wrapped_key: entry.wrapped_key.as_slice(),
        })
        .collect();
    let unwrapped = unwrap_dek(refs, device_encapsulation_secret_key).map_err(|err| {
        SyncError::Crypto(format!("failed to unwrap head user key epoch: {err:?}"))
    })?;
    let head_secret_arr: [u8; 32] = unwrapped.as_slice().try_into().map_err(|_| {
        SyncError::Crypto("unwrapped user key epoch secret is not 32 bytes".to_owned())
    })?;
    let head_secret = Zeroizing::new(head_secret_arr);

    let head_epoch = u32::try_from(f64_to_u64(verified_chain.head_key_epoch))
        .map_err(|_| SyncError::Protocol("verified head_key_epoch out of u32 range".to_owned()))?;
    let derived_head_fp = compute_user_encryption_key_fingerprint(&head_secret)?;
    if derived_head_fp != verified_chain.head_user_encryption_key_fingerprint {
        return Err(SyncError::Crypto(
            "unwrapped head user key epoch does not match verified chain head fingerprint"
                .to_owned(),
        ));
    }

    let mut secrets_by_epoch = BTreeMap::new();
    if head_epoch > 1 {
        let kr_val = resp
            .get("sealedUserKeyring")
            .and_then(Value::as_object)
            .ok_or_else(|| {
                SyncError::Protocol(
                    "device-state/keys missing sealedUserKeyring for keyEpoch > 1".to_owned(),
                )
            })?;
        let kr_wire = parse_sealed_user_keyring_wire(kr_val)?;
        let opened = open_user_keyring(crypto, &kr_wire, &head_secret)?;
        for entry in opened {
            let expected_fp = verified_chain
                .key_epoch_fingerprints
                .get(usize::try_from(entry.key_epoch - 1).unwrap_or(usize::MAX));
            if expected_fp.map(String::as_str)
                != Some(entry.user_encryption_key_fingerprint.as_str())
            {
                return Err(SyncError::Crypto(format!(
                    "sealedUserKeyring epoch {} fingerprint disagrees with verified device chain",
                    entry.key_epoch
                )));
            }
            secrets_by_epoch.insert(entry.key_epoch, entry.secret);
        }
    }
    secrets_by_epoch.insert(head_epoch, head_secret);

    Ok(RecoveredUserKeyEpochs {
        head_key_epoch: head_epoch,
        secrets_by_epoch,
    })
}

struct FetchedDeviceChainPages {
    links: Vec<Value>,
    server_head_version: Option<u64>,
    server_head_hash: Option<String>,
}

struct DecodedKeyEnvelope {
    key_fingerprint: String,
    kem_ciphertext: Vec<u8>,
    wrapped_key: Vec<u8>,
}

fn fetch_device_chain_pages<H: HttpPort + ?Sized, K: ClockPort + ?Sized>(
    client: &mut SyncHttpClient<'_, H, K>,
    user_id: &str,
    mut after_version: u64,
) -> Result<FetchedDeviceChainPages, SyncError> {
    let mut all_link_values: Vec<Value> = Vec::new();
    let mut server_head_version: Option<u64> = None;
    let mut server_head_hash: Option<String> = None;
    for _page in 0..MAX_DEVICE_CHAIN_PAGES {
        let path = if after_version > 0 {
            format!("/auth/device-states/{user_id}?afterVersion={after_version}")
        } else {
            format!("/auth/device-states/{user_id}")
        };
        let resp = client.get_json(&path, true)?;
        if let Some(head) = resp.get("head").and_then(Value::as_object) {
            if let Some(ver) = head.get("version").and_then(Value::as_u64) {
                server_head_version = Some(ver);
            }
            if let Some(hash) = head.get("stateHash").and_then(Value::as_str) {
                server_head_hash = Some(hash.to_owned());
            }
        }
        let links = resp.get("links").and_then(Value::as_array).ok_or_else(|| {
            SyncError::Protocol("device-states response missing links array".to_owned())
        })?;
        if links.is_empty() {
            break;
        }
        let mut last_ver_in_page = after_version;
        for link in links {
            let link_ver = link
                .get("state")
                .and_then(|s| s.get("version"))
                .and_then(Value::as_u64)
                .ok_or_else(|| {
                    SyncError::Protocol(
                        "device-states link missing integer state.version".to_owned(),
                    )
                })?;
            if link_ver <= last_ver_in_page {
                return Err(SyncError::Protocol(
                    "device-states page links did not advance strictly in version order".to_owned(),
                ));
            }
            last_ver_in_page = link_ver;
            all_link_values.push(link.clone());
        }
        after_version = last_ver_in_page;
        let done_by_head = server_head_version.is_some_and(|hv| after_version >= hv);
        if done_by_head || links.len() < USER_DEVICE_CHAIN_PAGE_LIMIT {
            break;
        }
    }
    Ok(FetchedDeviceChainPages {
        links: all_link_values,
        server_head_version,
        server_head_hash,
    })
}

fn decode_key_envelopes(resp: &Value) -> Result<Vec<DecodedKeyEnvelope>, SyncError> {
    let raw_envelopes = resp
        .get("keyEnvelopes")
        .and_then(Value::as_array)
        .ok_or_else(|| {
            SyncError::Protocol("device-state/keys response missing keyEnvelopes".to_owned())
        })?;
    let mut decoded_entries = Vec::with_capacity(raw_envelopes.len());
    for env in raw_envelopes {
        let Some(obj) = env.as_object() else {
            return Err(SyncError::Protocol(
                "keyEnvelope must be an object".to_owned(),
            ));
        };
        let fp = obj
            .get("recipientKeyFingerprint")
            .or_else(|| obj.get("deviceEncapsulationKeyFingerprint"))
            .or_else(|| obj.get("keyFingerprint"))
            .and_then(Value::as_str)
            .ok_or_else(|| {
                SyncError::Protocol("keyEnvelope missing recipientKeyFingerprint".to_owned())
            })?;
        let kem_b64 = obj
            .get("kemCipherText")
            .and_then(Value::as_str)
            .ok_or_else(|| SyncError::Protocol("keyEnvelope missing kemCipherText".to_owned()))?;
        let wrap_b64 = obj
            .get("wrappedKey")
            .and_then(Value::as_str)
            .ok_or_else(|| SyncError::Protocol("keyEnvelope missing wrappedKey".to_owned()))?;
        let kem = decode_canonical_base64(kem_b64).ok_or_else(|| {
            SyncError::Crypto("invalid base64 keyEnvelope kemCipherText".to_owned())
        })?;
        let wrapped = decode_canonical_base64(wrap_b64)
            .ok_or_else(|| SyncError::Crypto("invalid base64 keyEnvelope wrappedKey".to_owned()))?;
        decoded_entries.push(DecodedKeyEnvelope {
            key_fingerprint: fp.to_owned(),
            kem_ciphertext: kem,
            wrapped_key: wrapped,
        });
    }
    Ok(decoded_entries)
}

fn parse_sealed_user_keyring_wire(
    obj: &serde_json::Map<String, Value>,
) -> Result<SealedUserKeyringWire, SyncError> {
    let req_s = |k: &str| -> Result<String, SyncError> {
        obj.get(k)
            .and_then(Value::as_str)
            .map(str::to_owned)
            .ok_or_else(|| SyncError::Protocol(format!("sealedUserKeyring missing {k}")))
    };
    let req_u32 = |k: &str| -> Result<u32, SyncError> {
        obj.get(k)
            .and_then(Value::as_u64)
            .and_then(|n| u32::try_from(n).ok())
            .ok_or_else(|| SyncError::Protocol(format!("sealedUserKeyring missing u32 {k}")))
    };
    Ok(SealedUserKeyringWire {
        version: req_u32("version")?,
        sealing_suite: req_s("sealingSuite")?,
        user_id: req_s("userId")?,
        key_epoch: req_u32("keyEpoch")?,
        user_encryption_key_fingerprint: req_s("userEncryptionKeyFingerprint")?,
        iv: req_s("iv")?,
        sealed: req_s("sealed")?,
    })
}

fn apply_advance_to_chain(
    starting: Option<UserDeviceChain>,
    user_id: &str,
    root_signing_fp: &str,
    root_recovery_fp: &str,
    advance: &ChainAdvance,
) -> Result<UserDeviceChain, SyncError> {
    let mut chain = starting.unwrap_or_else(|| UserDeviceChain {
        user_id: user_id.to_owned(),
        root_signing_key_fingerprint: root_signing_fp.to_owned(),
        root_recovery_key_fingerprint: root_recovery_fp.to_owned(),
        head_version: 0.0,
        head_key_epoch: 0.0,
        head_user_encryption_key_fingerprint: String::new(),
        head_state_hash: None,
        devices: Vec::new(),
        key_epoch_fingerprints: Vec::new(),
    });
    for &(pos, _) in &advance.removals {
        if let Some(dev) = chain.devices.get_mut(pos) {
            dev.active = false;
        }
    }
    for added in &advance.added_devices {
        let pk_bytes = decode_canonical_base64(&added.signing_public_key).ok_or_else(|| {
            SyncError::Crypto("verified added device signing_public_key invalid base64".to_owned())
        })?;
        chain.devices.push(ChainDevice {
            device_id: added.device_id.clone(),
            signing_key_fingerprint: added.signing_key_fingerprint.clone(),
            encapsulation_key_fingerprint: added.encapsulation_key_fingerprint.clone(),
            added_at: added.added_at.clone(),
            active: added.removed_version.is_none(),
            signing_public_key: HeldSigningKey::Bytes(pk_bytes),
        });
    }
    for opened in &advance.opened_key_epochs {
        chain
            .key_epoch_fingerprints
            .push(opened.user_encryption_key_fingerprint.clone());
    }
    if let Some(head) = &advance.head {
        chain.head_version = head.version;
        chain.head_key_epoch = head.key_epoch;
        chain
            .head_user_encryption_key_fingerprint
            .clone_from(&head.user_encryption_key_fingerprint);
        if let Some(last_hash) = advance.state_hashes.last() {
            chain.head_state_hash = Some(hex_lower(last_hash));
        }
    }
    Ok(chain)
}

#[allow(clippy::cast_possible_truncation, clippy::cast_sign_loss)]
fn f64_to_u64(v: f64) -> u64 {
    if v.is_finite() && v >= 0.0 {
        v as u64
    } else {
        0
    }
}
