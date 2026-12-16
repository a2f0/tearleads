//! Browser/local Continuity dataset seeding, sync-refusals fixture seeding, and
//! local seed verification (`seedLocalContinuity`, `seedLocalSyncRefusals`,
//! `seedVerifyLocal`) backed by `tearleads-engine::seed` with zero `std::fs`.

#[cfg(not(target_arch = "wasm32"))]
use serde_json::{Map, Value};
use tearleads_client::repos::device_enrollments::{
    DeviceEnrollmentStatus, get_user_device_enrollment,
};
#[cfg(not(target_arch = "wasm32"))]
use tearleads_core::keying::base64::decode_canonical_base64;
use tearleads_core::pqc::ML_KEM1024_SECRET_KEY_BYTES;
use tearleads_engine::auth::device_enrollment::decode_key_epoch_secrets;
use tearleads_engine::seed::refusals::{
    SeedSyncRefusalsLocalInput, SeedSyncRefusalsLocalResult, seed_sync_refusals_local,
};
use tearleads_engine::seed::runner::{
    SeedContinuityLocalInput, SeedContinuityLocalReport, seed_continuity_local,
};
use tearleads_engine::seed::spec::MemoryAssetSource;
use tearleads_engine::seed::verify::{VerifySeedLocalInput, VerifySeedReport, verify_seed_local};
use tearleads_engine::sync::crypto::derive_user_encryption_key_pair;
use zeroize::Zeroizing;

#[cfg(not(target_arch = "wasm32"))]
use crate::commands::{opt_bool, opt_str, req_str};
use crate::commands_backup::HostEncryptedBlobStore;
use crate::host_bridge::{EngineHostCallbacks, FixedClock, HostStoragePort};
#[cfg(not(target_arch = "wasm32"))]
use crate::remote_tape::req_b64_secret;
use crate::session_state::WasmEngineState;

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

fn require_local_seeding_enabled(state: &WasmEngineState) -> Result<(), (&'static str, String)> {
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
        },
    )
    .map_err(|e| ("seed_error", e.to_string()))?;
    state.primary_doc_cache.clear();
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
        },
    )
    .map_err(|e| ("seed_verification_failed", e.to_string()))
}

#[cfg(not(target_arch = "wasm32"))]
#[inline(never)]
fn json_str_obj(entries: &[(&str, &str)]) -> Value {
    let mut map = Map::with_capacity(entries.len());
    for &(k, v) in entries {
        map.insert(k.to_owned(), Value::String(v.to_owned()));
    }
    Value::Object(map)
}

#[cfg(not(target_arch = "wasm32"))]
#[inline(never)]
fn json_u64_fields(map: &mut Map<String, Value>, entries: &[(&str, u64)]) {
    for &(k, v) in entries {
        map.insert(k.to_owned(), Value::from(v));
    }
}

#[cfg(not(target_arch = "wasm32"))]
fn parse_opt_b64_secret(
    params: &Value,
    field: &str,
) -> Result<Option<Zeroizing<Vec<u8>>>, (&'static str, String)> {
    match params.get(field) {
        None | Some(Value::Null) => Ok(None),
        Some(_) => req_b64_secret(params, field).map(Some),
    }
}

#[cfg(not(target_arch = "wasm32"))]
fn parse_memory_assets_json(params: &Value) -> Result<MemoryAssetSource, (&'static str, String)> {
    let Some(assets_obj) = params.get("assets").and_then(Value::as_object) else {
        return Err(crate::cmd_errors::err_msg(
            "invalid_params",
            "missing required 'assets' object mapping relative paths to base64 bytes",
        ));
    };
    let mut pairs = Vec::with_capacity(assets_obj.len());
    for (rel_path, raw_val) in assets_obj {
        let Some(b64) = raw_val.as_str() else {
            return Err((
                "invalid_params",
                format!("asset '{rel_path}' must be a base64 string"),
            ));
        };
        let bytes = decode_canonical_base64(b64).ok_or_else(|| {
            (
                "invalid_params",
                format!("asset '{rel_path}' must be canonical base64"),
            )
        })?;
        pairs.push((rel_path.clone(), bytes));
    }
    build_memory_assets_raw(pairs.len(), pairs)
}

#[cfg(not(target_arch = "wasm32"))]
type BlobOverrideOwned = (Zeroizing<Vec<u8>>, String);

#[cfg(not(target_arch = "wasm32"))]
fn parse_blob_override_json(
    params: &Value,
) -> Result<Option<BlobOverrideOwned>, (&'static str, String)> {
    if params.get("blobKeyBase64").is_none() && params.get("blobNamespace").is_none() {
        return Ok(None);
    }
    let key = req_b64_secret(params, "blobKeyBase64")?;
    let ns = req_str(params, "blobNamespace")?.to_owned();
    Ok(Some((key, ns)))
}

#[cfg(not(target_arch = "wasm32"))]
#[inline(never)]
pub(crate) fn cmd_seed_local_continuity<H: EngineHostCallbacks>(
    host: &H,
    state: &mut WasmEngineState,
    params: &Value,
) -> Result<Value, (&'static str, String)> {
    let signing_key = req_b64_secret(params, "signingPrivateKeyBase64")?;
    let epoch1 = parse_opt_b64_secret(params, "epoch1UserEncryptionSecretKeyBase64")?;
    let blob_ov = parse_blob_override_json(params)?;
    let r = seed_local_continuity_core(
        host,
        state,
        req_str(params, "organizationId")?,
        opt_str(params, "referenceDate")?,
        opt_bool(params, "applyMemberAdditions", false)?,
        SeedLocalCommonCore {
            root_id: req_str(params, "rootId")?,
            writer_user_id: req_str(params, "writerUserId")?,
            signing_private_key: &signing_key,
            explicit_epoch1_key: epoch1.as_deref().map(Vec::as_slice),
            identity_trust_domain: opt_str(params, "identityTrustDomain")?,
            assets: parse_memory_assets_json(params)?,
            blob_override: blob_ov.as_ref().map(|(k, ns)| (k.as_slice(), ns.as_str())),
        },
    )?;
    let mut out = Map::with_capacity(11);
    out.insert("datasetSha256".to_owned(), Value::String(r.dataset_sha256));
    out.insert(
        "contactsContainerId".to_owned(),
        Value::String(r.contacts_container_id),
    );
    json_u64_fields(
        &mut out,
        &[
            ("documentsCreated", r.documents_created as u64),
            (
                "documentsSkippedExisting",
                r.documents_skipped_existing as u64,
            ),
            ("documentsSkippedPurged", r.documents_skipped_purged as u64),
            ("foldersCreated", r.folders_created as u64),
            ("foldersExisting", r.folders_existing as u64),
            ("foldersLeft", r.folders_left as u64),
            ("attachmentsWritten", r.attachments_written as u64),
            ("noteAdditionsApplied", r.note_additions_applied as u64),
            ("fileAdditionsApplied", r.file_additions_applied as u64),
        ],
    );
    Ok(Value::Object(out))
}

#[cfg(not(target_arch = "wasm32"))]
#[inline(never)]
pub(crate) fn cmd_seed_local_sync_refusals<H: EngineHostCallbacks>(
    host: &H,
    state: &mut WasmEngineState,
    params: &Value,
) -> Result<Value, (&'static str, String)> {
    let root_id = req_str(params, "rootId")?;
    let target_folder_id = opt_str(params, "targetFolderId")?.unwrap_or(root_id);
    let signing_key = req_b64_secret(params, "signingPrivateKeyBase64")?;
    let r = seed_local_sync_refusals_core(
        host,
        state,
        req_str(params, "organizationId")?,
        root_id,
        target_folder_id,
        &signing_key,
        opt_bool(params, "includeLocalSyncNotice", true)?,
    )?;
    let mut out = Map::with_capacity(7);
    out.insert(
        "blockedContainerCreateIds".to_owned(),
        json_str_obj(&[
            (
                "foreignParent",
                &r.blocked_container_create_ids.foreign_parent,
            ),
            ("pathTooDeep", &r.blocked_container_create_ids.path_too_deep),
        ]),
    );
    out.insert(
        "detachedOrganizationId".to_owned(),
        Value::String(r.detached_organization_id),
    );
    out.insert(
        "detachedPendingFolderMoveId".to_owned(),
        Value::String(r.detached_pending_folder_move_id),
    );
    out.insert(
        "detachedRetainedFolderId".to_owned(),
        Value::String(r.detached_retained_folder_id),
    );
    out.insert(
        "documentLocalIds".to_owned(),
        json_str_obj(&[
            ("activeOrphan", &r.document_local_ids.active_orphan),
            ("detachedOrphan", &r.document_local_ids.detached_orphan),
            (
                "incomingQuarantined",
                &r.document_local_ids.incoming_quarantined,
            ),
            ("moveAccessDenied", &r.document_local_ids.move_access_denied),
            (
                "moveDestinationDeleted",
                &r.document_local_ids.move_destination_deleted,
            ),
            (
                "movePartiallyApplied",
                &r.document_local_ids.move_partially_applied,
            ),
            ("rekeyExhausted", &r.document_local_ids.rekey_exhausted),
            ("remotelyPurged", &r.document_local_ids.remotely_purged),
            ("requestTooLarge", &r.document_local_ids.request_too_large),
            (
                "twoFactorRequired",
                &r.document_local_ids.two_factor_required,
            ),
            (
                "writeAccessDenied",
                &r.document_local_ids.write_access_denied,
            ),
        ]),
    );
    out.insert(
        "fixtureCount".to_owned(),
        Value::from(r.fixture_count as u64),
    );
    out.insert(
        "noticeId".to_owned(),
        r.notice_id.map_or(Value::Null, Value::String),
    );
    Ok(Value::Object(out))
}

#[cfg(not(target_arch = "wasm32"))]
#[inline(never)]
pub(crate) fn cmd_seed_verify_local<H: EngineHostCallbacks>(
    host: &H,
    state: &WasmEngineState,
    params: &Value,
) -> Result<Value, (&'static str, String)> {
    let signing_key = req_b64_secret(params, "signingPrivateKeyBase64")?;
    let epoch1 = parse_opt_b64_secret(params, "epoch1UserEncryptionSecretKeyBase64")?;
    let blob_ov = parse_blob_override_json(params)?;
    let r = seed_verify_local_core(
        host,
        state,
        opt_str(params, "verifyFoldersReferenceDate")?,
        opt_bool(params, "expectMemberAdditions", false)?,
        SeedLocalCommonCore {
            root_id: req_str(params, "rootId")?,
            writer_user_id: req_str(params, "writerUserId")?,
            signing_private_key: &signing_key,
            explicit_epoch1_key: epoch1.as_deref().map(Vec::as_slice),
            identity_trust_domain: opt_str(params, "identityTrustDomain")?,
            assets: parse_memory_assets_json(params)?,
            blob_override: blob_ov.as_ref().map(|(k, ns)| (k.as_slice(), ns.as_str())),
        },
    )?;
    let mut out = Map::with_capacity(5);
    out.insert("verified".to_owned(), Value::Bool(true));
    json_u64_fields(
        &mut out,
        &[
            ("documentsVerified", r.documents_verified as u64),
            ("foldersVerified", r.folders_verified as u64),
            ("attachmentsVerified", r.attachments_verified as u64),
            ("plaintextBytesVerified", r.plaintext_bytes_verified),
        ],
    );
    Ok(Value::Object(out))
}
