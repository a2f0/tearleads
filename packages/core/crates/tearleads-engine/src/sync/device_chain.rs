//! User device-chain synchronization (`GET /auth/device-states/{userId}`),
//! cryptographic verification via [`tearleads_core::keying::device::chain::ChainRun`]
//! + ML-DSA-87 obligations, monotonic anti-rollback checkpointing in
//! `user_device_chain_checkpoints`, and own-device key-epoch recovery
//! (`GET /auth/device-state/keys`).

use serde_json::Value;
use tearleads_client::ports::{ClockPort, HttpPort, StoragePort};
use tearleads_client::repos::RepoError;
use tearleads_client::repos::identity_pins::{
    UserDeviceChainCheckpoint, advance_user_device_chain_checkpoint, device_chain_scope,
    get_trusted_user_identity_pin, get_user_device_chain_checkpoint,
};
use tearleads_core::hash::sha256_bytes;
use tearleads_core::keying::base64::decode_canonical_base64;
use tearleads_core::keying::device::chain::{ChainMode, ChainRun, RootIdentity};
use tearleads_core::keying::device::progress::{
    ChainAdvance, ChainDevice, HeldSigningKey, UserDeviceChain,
};
use tearleads_core::keying::{Obligations, read_artifact};

use super::device_chain_step::{DeviceChainSyncStep, DeviceChainTarget, refuse_withheld_chain};
pub use super::device_keys::{
    EpochSecretMap, RecoveredUserKeyEpochs, fetch_and_open_user_device_keys,
    open_user_device_keys_response,
};
use super::http::SyncHttpClient;
use super::verified_read::run_verified_read;
use super::{
    SyncError, artifact_from_json, f64_to_u64, hex_lower, validate_path_segment, verify_obligations,
};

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

/// Parameters for [`sync_user_device_chain`].
#[derive(Debug)]
pub struct SyncUserDeviceChainParams<'a> {
    /// Target user identifier.
    pub user_id: &'a str,
    /// Pinned root ML-DSA-87 public key bytes (`2,592` bytes).
    /// Must match an existing `trusted_user_identity_pins` row for
    /// `(api_origin, user_id)` (established via `fetch_and_pin_user_identity`
    /// or self-pinning); unpinned calls fail closed so rollback protection
    /// cannot be reset by supplying alternate root keys.
    pub root_signing_public_key: &'a [u8],
    /// Pinned root ML-KEM-1024 public key bytes (`1,568` bytes).
    pub root_recovery_public_key: &'a [u8],
    /// Previously verified chain prefix to advance from, or `None` to verify from genesis.
    pub starting_chain: Option<UserDeviceChain>,
    /// Current ISO-8601 timestamp for checkpoint updates.
    pub now_iso: &'a str,
}

/// Fetches, verifies, and checkpoints a user's device chain from
/// `GET /auth/device-states/{userId}?afterVersion=...` against their pinned
/// root identity keys (`UserDeviceChain.tla`, `DurableIdentityBinding.tla`).
///
/// Every link's ML-DSA-87 signature is verified before trusting any advance or
/// writing `user_device_chain_checkpoints`. When `trusted_user_identity_pins`
/// already holds a pin for `(api_origin, user_id)`, the supplied root keys must
/// match that pin; rollbacks and same-version equivocation against the stored
/// checkpoint are refused.
///
/// # Errors
/// Returns [`SyncError`] on HTTP failure, invalid path ID, root-pin conflict,
/// keying/signature refusal, pagination overflow, rollback, or equivocation.
pub fn sync_user_device_chain<S, H, K>(
    storage: &mut S,
    client: &mut SyncHttpClient<'_, H, K>,
    params: SyncUserDeviceChainParams<'_>,
) -> Result<SyncedUserDeviceChain, SyncError>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
{
    let mut step = DeviceChainSyncStep::new(DeviceChainTarget {
        user_id: params.user_id.to_owned(),
        root_signing_public_key: params.root_signing_public_key.to_vec(),
        root_recovery_public_key: params.root_recovery_public_key.to_vec(),
        starting_chain: params.starting_chain,
    });
    run_verified_read(&mut step, storage, client, params.now_iso)
}

pub(crate) struct PreparedDeviceChainSync {
    pub(crate) root_signing_fp: String,
    pub(crate) root_recovery_fp: String,
    pub(crate) stored_cp: Option<UserDeviceChainCheckpoint>,
    pub(crate) start_version: u64,
    pub(crate) starting_head_hash: Option<String>,
}

pub(crate) fn prepare_device_chain_sync<S: StoragePort + ?Sized>(
    storage: &mut S,
    api_origin: &str,
    user_id: &str,
    root_signing_public_key: &[u8],
    root_recovery_public_key: &[u8],
    starting_chain: Option<&UserDeviceChain>,
) -> Result<PreparedDeviceChainSync, SyncError> {
    validate_path_segment(user_id, "userId")?;
    let root_signing_fp = hex_lower(&sha256_bytes(root_signing_public_key));
    let root_recovery_fp = hex_lower(&sha256_bytes(root_recovery_public_key));
    verify_root_identity_pin(
        storage,
        api_origin,
        user_id,
        &root_signing_fp,
        &root_recovery_fp,
    )?;
    let stored_cp = get_user_device_chain_checkpoint(
        storage,
        api_origin,
        user_id,
        &root_signing_fp,
        &root_recovery_fp,
    )?;
    let start_version = match starting_chain {
        Some(c) => f64_to_u64(c.head_version)?,
        None => 0,
    };
    let starting_head_hash = starting_chain.and_then(|c| c.head_state_hash.clone());
    Ok(PreparedDeviceChainSync {
        root_signing_fp,
        root_recovery_fp,
        stored_cp,
        start_version,
        starting_head_hash,
    })
}

pub(crate) fn finalize_device_chain_sync<S: StoragePort + ?Sized>(
    storage: &mut S,
    api_origin: &str,
    params: SyncUserDeviceChainParams<'_>,
    prep: PreparedDeviceChainSync,
    pages: FetchedDeviceChainPages,
) -> Result<SyncedUserDeviceChain, SyncError> {
    let mut synced = verify_device_chain_pages(api_origin, params, prep, pages)?;
    synced.checkpoint = advance_user_device_chain_checkpoint(storage, &synced.checkpoint)?;
    Ok(synced)
}

/// Verifies the pages of a device chain. The checkpoint in the result is not stored yet.
pub(super) fn verify_device_chain_pages(
    api_origin: &str,
    params: SyncUserDeviceChainParams<'_>,
    prep: PreparedDeviceChainSync,
    pages: FetchedDeviceChainPages,
) -> Result<SyncedUserDeviceChain, SyncError> {
    refuse_withheld_chain(api_origin, params.user_id, &prep, &pages)?;
    let advance = verify_chain_links(&params, &pages.links)?;

    let final_chain = apply_advance_to_chain(
        params.starting_chain,
        params.user_id,
        &prep.root_signing_fp,
        &prep.root_recovery_fp,
        &advance,
    )?;

    let head_ver_i64 = i64::try_from(f64_to_u64(final_chain.head_version)?)
        .map_err(|_| SyncError::protocol("device chain head version out of i64 range"))?;
    let head_hash = final_chain
        .head_state_hash
        .clone()
        .ok_or_else(|| SyncError::protocol("verified device chain missing head state hash"))?;

    if let Some(srv_ver) = pages.server_head_version
        && i64::try_from(srv_ver).ok() != Some(head_ver_i64)
    {
        return Err(SyncError::Protocol(format!(
            "device-states server head version {srv_ver} disagreed with verified version {head_ver_i64}"
        )));
    }
    if let Some(srv_hash) = pages.server_head_hash
        && srv_hash != head_hash
    {
        return Err(SyncError::protocol(
            "device-states server head stateHash disagreed with verified head hash",
        ));
    }

    if let Some(cp) = &prep.stored_cp {
        verify_chain_extends_checkpoint(
            api_origin,
            params.user_id,
            cp,
            prep.start_version,
            prep.starting_head_hash.as_deref(),
            head_ver_i64,
            &advance.state_hashes,
        )?;
    }

    Ok(SyncedUserDeviceChain {
        chain: final_chain,
        advance,
        checkpoint: UserDeviceChainCheckpoint {
            identity_trust_domain: api_origin.to_owned(),
            user_id: params.user_id.to_owned(),
            root_signing_key_fingerprint: prep.root_signing_fp,
            root_recovery_key_fingerprint: prep.root_recovery_fp,
            version: head_ver_i64,
            state_hash: head_hash,
            updated_at: params.now_iso.to_owned(),
        },
    })
}

pub(crate) fn verify_chain_links(
    params: &SyncUserDeviceChainParams<'_>,
    all_link_values: &[Value],
) -> Result<ChainAdvance, SyncError> {
    let identity = RootIdentity::new(
        params.user_id,
        params.root_signing_public_key,
        params.root_recovery_public_key,
    );
    let mut run = ChainRun::start(&identity, params.starting_chain.clone(), ChainMode::Chain)?;
    let mut obligations = Obligations::new();
    let mut advance_err: Option<SyncError> = None;
    for link_val in all_link_values {
        let artifact = match artifact_from_json(link_val) {
            Ok(a) => a,
            Err(err) => {
                advance_err = Some(err);
                break;
            }
        };
        let step_res = match read_artifact(Some(&artifact), "link", |val| {
            run.advance(val, &mut obligations)
        }) {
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
    // Always settle ML-DSA-87 signature obligations FIRST (matching `settleKeyingOutcome`),
    // before surfacing any structural/transition refusal recorded after earlier links.
    verify_obligations(&obligations)?;
    if let Some(err) = advance_err {
        return Err(err);
    }
    Ok(run.finish()?)
}

fn verify_root_identity_pin<S: StoragePort + ?Sized>(
    storage: &mut S,
    api_origin: &str,
    user_id: &str,
    root_signing_fp: &str,
    root_recovery_fp: &str,
) -> Result<(), SyncError> {
    let Some(pin) = get_trusted_user_identity_pin(storage, api_origin, user_id)? else {
        return Err(SyncError::Protocol(format!(
            "user root identity for {user_id} is not pinned in trusted_user_identity_pins; pin identity before syncing device chain"
        )));
    };
    if pin.signing_key_fingerprint != root_signing_fp
        || pin.encapsulation_key_fingerprint != root_recovery_fp
    {
        return Err(RepoError::EquivocationDetected {
            scope: format!("trusted_user_identity_pins:{api_origin}/{user_id}"),
            detail: format!(
                "supplied root keys ({root_signing_fp}:{root_recovery_fp}) disagree with pinned identity ({}:{})",
                pin.signing_key_fingerprint, pin.encapsulation_key_fingerprint
            ),
        }
        .into());
    }
    Ok(())
}

pub(crate) fn verify_chain_extends_checkpoint(
    api_origin: &str,
    user_id: &str,
    cp: &UserDeviceChainCheckpoint,
    start_version: u64,
    starting_head_hash: Option<&str>,
    head_ver_i64: i64,
    advance_state_hashes: &[[u8; 32]],
) -> Result<(), SyncError> {
    let scope = device_chain_scope(api_origin, user_id);
    if head_ver_i64 < cp.version {
        return Err(RepoError::RollbackDetected {
            scope,
            stored_version: cp.version,
            candidate_version: head_ver_i64,
        }
        .into());
    }
    let cp_ver_u64 = u64::try_from(cp.version)
        .map_err(|_| SyncError::protocol("stored device chain checkpoint version < 0"))?;
    if cp_ver_u64 > start_version {
        let offset = usize::try_from(cp_ver_u64 - start_version - 1)
            .map_err(|_| SyncError::protocol("checkpoint offset out of usize range"))?;
        let observed = advance_state_hashes.get(offset).map(|h| hex_lower(h));
        if observed.as_deref() != Some(cp.state_hash.as_str()) {
            return Err(RepoError::EquivocationDetected {
                scope,
                detail: format!(
                    "verified device chain state at version {} ({observed:?}) forked from stored checkpoint ({})",
                    cp.version, cp.state_hash
                ),
            }
            .into());
        }
        return Ok(());
    }
    if cp_ver_u64 == start_version {
        if starting_head_hash != Some(cp.state_hash.as_str()) {
            return Err(RepoError::EquivocationDetected {
                scope,
                detail: format!(
                    "starting_chain head at version {} ({starting_head_hash:?}) conflicts with stored checkpoint ({})",
                    cp.version, cp.state_hash
                ),
            }
            .into());
        }
        return Ok(());
    }
    Err(SyncError::Protocol(format!(
        "starting_chain version {start_version} is ahead of stored checkpoint version {}; resync from genesis or checkpoint",
        cp.version
    )))
}

pub(crate) struct FetchedDeviceChainPages {
    pub(crate) links: Vec<Value>,
    pub(crate) server_head_version: Option<u64>,
    pub(crate) server_head_hash: Option<String>,
}

pub(crate) fn device_chain_page_path(user_id: &str, after_version: u64) -> String {
    if after_version > 0 {
        format!("/auth/device-states/{user_id}?afterVersion={after_version}")
    } else {
        format!("/auth/device-states/{user_id}")
    }
}

pub(crate) fn parse_device_chain_page(
    resp: &Value,
    after_version: u64,
    all_links: &mut Vec<Value>,
) -> Result<(u64, Option<u64>, Option<String>, bool), SyncError> {
    let head = resp.get("head").and_then(Value::as_object);
    let server_head_version = head.and_then(|h| h.get("version")).and_then(Value::as_u64);
    let server_head_hash = head
        .and_then(|h| h.get("stateHash"))
        .and_then(Value::as_str)
        .map(str::to_owned);
    let links = resp
        .get("links")
        .and_then(Value::as_array)
        .ok_or_else(|| SyncError::protocol("device-states response missing links array"))?;
    if links.is_empty() {
        return Ok((after_version, server_head_version, server_head_hash, true));
    }
    let mut last_ver_in_page = after_version;
    for link in links {
        let link_ver = link
            .get("state")
            .and_then(|s| s.get("version"))
            .and_then(Value::as_u64)
            .ok_or_else(|| {
                SyncError::protocol("device-states link missing integer state.version")
            })?;
        if link_ver <= last_ver_in_page {
            return Err(SyncError::protocol(
                "device-states page links did not advance strictly in version order",
            ));
        }
        last_ver_in_page = link_ver;
        all_links.push(link.clone());
    }
    let done_by_head = server_head_version.is_some_and(|hv| last_ver_in_page >= hv);
    let reached_end = done_by_head || links.len() < USER_DEVICE_CHAIN_PAGE_LIMIT;
    Ok((
        last_ver_in_page,
        server_head_version,
        server_head_hash,
        reached_end,
    ))
}

pub(crate) fn fetch_device_chain_pages<H: HttpPort + ?Sized, K: ClockPort + ?Sized>(
    client: &mut SyncHttpClient<'_, H, K>,
    user_id: &str,
    mut after_version: u64,
) -> Result<FetchedDeviceChainPages, SyncError> {
    let mut all_link_values: Vec<Value> = Vec::new();
    let mut server_head_version: Option<u64> = None;
    let mut server_head_hash: Option<String> = None;
    let mut reached_end = false;
    for _page in 0..MAX_DEVICE_CHAIN_PAGES {
        let path = device_chain_page_path(user_id, after_version);
        let resp = client.get_json(&path, true)?;
        let (next_ver, srv_ver, srv_hash, done) =
            parse_device_chain_page(&resp, after_version, &mut all_link_values)?;
        after_version = next_ver;
        server_head_version = srv_ver;
        server_head_hash = srv_hash;
        if done {
            reached_end = true;
            break;
        }
    }
    if !reached_end {
        return Err(SyncError::Protocol(format!(
            "device-states pagination exceeded maximum {MAX_DEVICE_CHAIN_PAGES} pages before reaching chain head"
        )));
    }
    Ok(FetchedDeviceChainPages {
        links: all_link_values,
        server_head_version,
        server_head_hash,
    })
}

pub(crate) fn apply_advance_to_chain(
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
            SyncError::crypto("verified added device signing_public_key invalid base64")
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
