//! Browser/local Continuity dataset seeding, sync-refusals fixture seeding, and
//! local seed verification (`seedLocalContinuity`, `seedLocalSyncRefusals`,
//! `seedVerifyLocal`) backed by `tearleads-engine::seed` with zero `std::fs`.

use tearleads_client::ports::RngPort;
use tearleads_client::repos::device_enrollments::{
    DeviceEnrollmentStatus, get_user_device_enrollment,
};
use tearleads_core::keying::base64::encode_canonical_base64;
use tearleads_core::pqc::ML_KEM1024_SECRET_KEY_BYTES;
use tearleads_engine::auth::device_enrollment::decode_key_epoch_secrets;
use tearleads_engine::seed::documents::SELF_CONTACT_LOCAL_ID_PREFIX;
use tearleads_engine::seed::refusals::{
    SeedSyncRefusalsLocalInput, SeedSyncRefusalsLocalResult, seed_sync_refusals_local,
};
use tearleads_engine::seed::runner::{
    LocalSeedSyncMode, SeedContinuityLocalInput, SeedContinuityLocalReport, seed_continuity_local,
};
use tearleads_engine::seed::spec::MemoryAssetSource;
use tearleads_engine::seed::verify::{VerifySeedLocalInput, VerifySeedReport, verify_seed_local};
use tearleads_engine::sync::crypto::derive_user_encryption_key_pair;
use tearleads_engine::sync::hex_lower;
use zeroize::Zeroizing;

use crate::commands_backup::HostEncryptedBlobStore;
use crate::host_bridge::{EngineHostCallbacks, FixedClock, HostRng, HostStoragePort};
use crate::session_state::WasmEngineState;

#[cfg(test)]
#[path = "commands_seed_json.rs"]
mod json_harness;

#[cfg(test)]
pub(crate) use self::json_harness::{
    cmd_seed_local_continuity, cmd_seed_local_sync_refusals, cmd_seed_verify_local,
};

pub(crate) const MAX_SEED_ASSET_COUNT: usize = 256;
pub(crate) const MAX_SEED_ASSET_TOTAL_BYTES: usize = 64 * 1024 * 1024;

/// Common typed inputs for local Continuity seeding and verification.
pub(crate) struct SeedLocalCommonCore<'a> {
    pub(crate) root_id: &'a str,
    pub(crate) writer_user_id: &'a str,
    pub(crate) signing_private_key: &'a [u8],
    pub(crate) explicit_epoch1_key: Option<&'a [u8]>,
    pub(crate) identity_trust_domain: Option<&'a str>,
    pub(crate) assets: MemoryAssetSource,
    pub(crate) blob_override: Option<(&'a [u8], &'a str)>,
}

/// Validates and resolves the epoch-1 ML-KEM-1024 user encryption secret key.
fn resolve_seed_epoch1_key_core<H: EngineHostCallbacks>(
    storage: &mut HostStoragePort<'_, H>,
    state: &WasmEngineState,
    explicit_key: Option<&[u8]>,
    identity_trust_domain: Option<&str>,
    writer_user_id: &str,
) -> Result<Option<Zeroizing<Vec<u8>>>, (&'static str, String)> {
    if let Some(explicit) = explicit_key {
        if explicit.len() != ML_KEM1024_SECRET_KEY_BYTES {
            return Err((
                "invalid_params",
                format!(
                    "'epoch1UserEncryptionSecretKeyBase64' must decode to {ML_KEM1024_SECRET_KEY_BYTES} bytes (got {})",
                    explicit.len()
                ),
            ));
        }
        return Ok(Some(Zeroizing::new(explicit.to_vec())));
    }
    let trust_domain = identity_trust_domain.or_else(|| {
        state
            .sync
            .as_ref()
            .map(|rt| rt.engine.config().api_origin.as_str())
    });
    let Some(trust_domain) = trust_domain else {
        return Ok(None);
    };
    let Some(row) = get_user_device_enrollment(storage, trust_domain, writer_user_id)
        .map_err(crate::cmd_errors::repo_err)?
    else {
        return Ok(None);
    };
    if row.status != DeviceEnrollmentStatus::Enrolled {
        return Ok(None);
    }
    let secrets = decode_key_epoch_secrets(&row.key_epoch_secrets)
        .map_err(|e| ("seed_error", e.to_string()))?;
    let Some(epoch1) = secrets.first() else {
        return Ok(None);
    };
    let pair =
        derive_user_encryption_key_pair(epoch1).map_err(|e| ("seed_error", e.to_string()))?;
    Ok(Some(pair.secret_key))
}

pub(crate) fn require_local_seeding_enabled(
    state: &WasmEngineState,
) -> Result<(), (&'static str, String)> {
    if state.local_seeding_enabled() {
        Ok(())
    } else {
        Err((
            "local_seeding_disabled",
            "local seeding commands are disabled on this engine instance; opt in via allowLocalSeeding: true"
                .to_owned(),
        ))
    }
}

/// Validates and builds a [`MemoryAssetSource`] from raw `(rel_path, bytes)` entries.
pub(crate) fn build_memory_assets_raw<I>(
    count: usize,
    entries: I,
) -> Result<MemoryAssetSource, (&'static str, String)>
where
    I: IntoIterator<Item = (String, Vec<u8>)>,
{
    if count == 0 || count > MAX_SEED_ASSET_COUNT {
        return Err((
            "invalid_params",
            format!("'assets' must contain 1..={MAX_SEED_ASSET_COUNT} entries"),
        ));
    }
    let mut source = MemoryAssetSource::new();
    let mut total_bytes = 0_usize;
    for (rel_path, bytes) in entries {
        if rel_path.is_empty() || rel_path.contains("..") || rel_path.starts_with('/') {
            return Err((
                "invalid_params",
                format!("invalid seed asset path '{rel_path}'"),
            ));
        }
        total_bytes = total_bytes.saturating_add(bytes.len());
        if total_bytes > MAX_SEED_ASSET_TOTAL_BYTES {
            return Err((
                "invalid_params",
                format!("total seed assets exceed {MAX_SEED_ASSET_TOTAL_BYTES}-byte limit"),
            ));
        }
        source.insert(rel_path, bytes);
    }
    Ok(source)
}

fn open_seed_blob_store<'h, H: EngineHostCallbacks>(
    host: &'h H,
    state: &WasmEngineState,
    blob_override: Option<(&[u8], &str)>,
) -> Result<HostEncryptedBlobStore<'h, H>, (&'static str, String)> {
    state
        .resolve_blob_encryption_raw(blob_override)?
        .open_store(host)
}

#[inline(never)]
pub(crate) fn seed_local_continuity_core<H: EngineHostCallbacks>(
    host: &H,
    state: &mut WasmEngineState,
    organization_id: &str,
    reference_date: Option<&str>,
    apply_member_additions: bool,
    mut common: SeedLocalCommonCore<'_>,
) -> Result<SeedContinuityLocalReport, (&'static str, String)> {
    require_local_seeding_enabled(state)?;
    let mut blob_store = open_seed_blob_store(host, state, common.blob_override)?;
    let mut storage = HostStoragePort::new(host);
    let epoch1_enc = resolve_seed_epoch1_key_core(
        &mut storage,
        state,
        common.explicit_epoch1_key,
        common.identity_trust_domain,
        common.writer_user_id,
    )?;
    let clock = FixedClock(host.now_ms());
    let (owner_self_local_id, owner_enc_pub_b64) =
        state
            .open_root_identity
            .as_ref()
            .map_or((None, None), |id| {
                (
                    Some(format!(
                        "{SELF_CONTACT_LOCAL_ID_PREFIX}{}",
                        id.signing_fingerprint()
                    )),
                    Some(encode_canonical_base64(&id.keys().recovery_public_key)),
                )
            });
    let mut peer_seed_bytes = [0_u8; 16];
    HostRng::new(host)
        .fill_bytes(&mut peer_seed_bytes)
        .map_err(|e| ("seed_error", e.to_string()))?;
    let runtime_peer_seed = hex_lower(&peer_seed_bytes);
    let res = seed_continuity_local(
        &mut storage,
        &mut blob_store,
        &clock,
        &mut common.assets,
        &SeedContinuityLocalInput {
            organization_id,
            root_id: common.root_id,
            writer_user_id: common.writer_user_id,
            signing_private_key: common.signing_private_key,
            epoch1_user_encryption_secret_key: epoch1_enc.as_deref().map(Vec::as_slice),
            reference_date,
            apply_member_additions,
            owner_self_contact_local_id: owner_self_local_id.as_deref(),
            owner_encapsulation_public_key_b64: owner_enc_pub_b64.as_deref(),
            runtime_peer_seed: Some(&runtime_peer_seed),
            sync_mode: LocalSeedSyncMode::DeviceFirstSync,
        },
    )
    .map_err(|e| ("seed_error", e.to_string()))?;
    state.primary_doc_cache.clear();
    if let Some(rt) = state.sync.as_mut() {
        let mut storage = HostStoragePort::new(host);
        let mut rng = HostRng::new(host);
        rt.enqueue_durable_outbound_syncs(&mut storage, &mut rng, false);
        rt.engine.request_local_intents_replay();
    }
    Ok(res)
}

#[inline(never)]
pub(crate) fn seed_local_sync_refusals_core<H: EngineHostCallbacks>(
    host: &H,
    state: &mut WasmEngineState,
    organization_id: &str,
    root_id: &str,
    target_folder_id: &str,
    signing_private_key: &[u8],
    include_local_sync_notice: bool,
) -> Result<SeedSyncRefusalsLocalResult, (&'static str, String)> {
    require_local_seeding_enabled(state)?;
    let mut storage = HostStoragePort::new(host);
    let clock = FixedClock(host.now_ms());
    let res = seed_sync_refusals_local(
        &mut storage,
        &clock,
        &SeedSyncRefusalsLocalInput {
            organization_id,
            root_id,
            target_folder_id,
            signing_private_key,
            include_local_sync_notice,
        },
    )
    .map_err(|e| ("seed_error", e.to_string()))?;
    state.primary_doc_cache.clear();
    Ok(res)
}

#[inline(never)]
pub(crate) fn seed_verify_local_core<H: EngineHostCallbacks>(
    host: &H,
    state: &WasmEngineState,
    verify_folders_reference_date: Option<&str>,
    expect_member_additions: bool,
    mut common: SeedLocalCommonCore<'_>,
) -> Result<VerifySeedReport, (&'static str, String)> {
    let mut blob_store = open_seed_blob_store(host, state, common.blob_override)?;
    let mut storage = HostStoragePort::new(host);
    let epoch1_enc = resolve_seed_epoch1_key_core(
        &mut storage,
        state,
        common.explicit_epoch1_key,
        common.identity_trust_domain,
        common.writer_user_id,
    )?;
    let (owner_self_local_id, owner_enc_pub_b64) =
        state
            .open_root_identity
            .as_ref()
            .map_or((None, None), |id| {
                (
                    Some(format!(
                        "{SELF_CONTACT_LOCAL_ID_PREFIX}{}",
                        id.signing_fingerprint()
                    )),
                    Some(encode_canonical_base64(&id.keys().recovery_public_key)),
                )
            });
    verify_seed_local(
        &mut storage,
        &mut blob_store,
        &mut common.assets,
        &VerifySeedLocalInput {
            root_id: common.root_id,
            writer_user_id: common.writer_user_id,
            signing_private_key: common.signing_private_key,
            epoch1_user_encryption_secret_key: epoch1_enc.as_deref().map(Vec::as_slice),
            verify_folders_reference_date,
            expect_member_additions,
            owner_self_contact_local_id: owner_self_local_id.as_deref(),
            owner_encapsulation_public_key_b64: owner_enc_pub_b64.as_deref(),
        },
    )
    .map_err(|e| ("seed_verification_failed", e.to_string()))
}
