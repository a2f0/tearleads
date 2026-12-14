//! Browser/local Continuity dataset seeding, sync-refusals fixture seeding, and
//! local seed verification (`seedLocalContinuity`, `seedLocalSyncRefusals`,
//! `seedVerifyLocal`) backed by `tearleads-engine::seed` with zero `std::fs`.

use serde_json::{Map, Value};
use tearleads_core::keying::base64::decode_canonical_base64;
use tearleads_engine::seed::refusals::{SeedSyncRefusalsLocalInput, seed_sync_refusals_local};
use tearleads_engine::seed::runner::{SeedContinuityLocalInput, seed_continuity_local};
use tearleads_engine::seed::spec::MemoryAssetSource;
use tearleads_engine::seed::verify::{VerifySeedLocalInput, verify_seed_local};
use zeroize::Zeroizing;

use crate::commands::{opt_bool, opt_str, req_str};
use crate::host_bridge::{EngineHostCallbacks, FixedClock, HostStoragePort};
use crate::remote_tape::req_b64_secret;
use crate::session_state::WasmEngineState;

const MAX_SEED_ASSET_COUNT: usize = 256;
const MAX_SEED_ASSET_TOTAL_BYTES: usize = 64 * 1024 * 1024;

#[inline(never)]
fn json_str_obj(entries: &[(&str, &str)]) -> Value {
    let mut map = Map::with_capacity(entries.len());
    for &(k, v) in entries {
        map.insert(k.to_owned(), Value::String(v.to_owned()));
    }
    Value::Object(map)
}

#[inline(never)]
fn json_u64_fields(map: &mut Map<String, Value>, entries: &[(&str, u64)]) {
    for &(k, v) in entries {
        map.insert(k.to_owned(), Value::from(v));
    }
}

fn parse_opt_b64_secret(
    params: &Value,
    field: &str,
) -> Result<Option<Zeroizing<Vec<u8>>>, (&'static str, String)> {
    match params.get(field) {
        None | Some(Value::Null) => Ok(None),
        Some(_) => req_b64_secret(params, field).map(Some),
    }
}

fn parse_memory_assets(params: &Value) -> Result<MemoryAssetSource, (&'static str, String)> {
    let Some(assets_obj) = params.get("assets").and_then(Value::as_object) else {
        return Err(crate::cmd_errors::err_msg(
            "invalid_params",
            "missing required 'assets' object mapping relative paths to base64 bytes",
        ));
    };
    if assets_obj.is_empty() || assets_obj.len() > MAX_SEED_ASSET_COUNT {
        return Err((
            "invalid_params",
            format!("'assets' must contain 1..={MAX_SEED_ASSET_COUNT} entries"),
        ));
    }
    let mut source = MemoryAssetSource::new();
    let mut total_bytes = 0_usize;
    for (rel_path, raw_val) in assets_obj {
        if rel_path.is_empty() || rel_path.contains("..") || rel_path.starts_with('/') {
            return Err((
                "invalid_params",
                format!("invalid seed asset path '{rel_path}'"),
            ));
        }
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
        total_bytes = total_bytes.saturating_add(bytes.len());
        if total_bytes > MAX_SEED_ASSET_TOTAL_BYTES {
            return Err((
                "invalid_params",
                format!("total seed assets exceed {MAX_SEED_ASSET_TOTAL_BYTES}-byte limit"),
            ));
        }
        source.insert(rel_path.clone(), bytes);
    }
    Ok(source)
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

#[inline(never)]
pub(crate) fn cmd_seed_local_continuity<H: EngineHostCallbacks>(
    host: &H,
    state: &mut WasmEngineState,
    params: &Value,
) -> Result<Value, (&'static str, String)> {
    require_local_seeding_enabled(state)?;
    let organization_id = req_str(params, "organizationId")?;
    let root_id = req_str(params, "rootId")?;
    let writer_user_id = req_str(params, "writerUserId")?;
    let signing_private_key = req_b64_secret(params, "signingPrivateKeyBase64")?;
    let epoch1_enc = parse_opt_b64_secret(params, "epoch1UserEncryptionSecretKeyBase64")?;
    let reference_date = opt_str(params, "referenceDate")?;
    let apply_member_additions = opt_bool(params, "applyMemberAdditions", false)?;
    let mut assets = parse_memory_assets(params)?;

    let mut blob_store = state.resolve_blob_encryption(params)?.open_store(host)?;
    let mut storage = HostStoragePort::new(host);
    let clock = FixedClock(host.now_ms());
    let r = seed_continuity_local(
        &mut storage,
        &mut blob_store,
        &clock,
        &mut assets,
        &SeedContinuityLocalInput {
            organization_id,
            root_id,
            writer_user_id,
            signing_private_key: &signing_private_key,
            epoch1_user_encryption_secret_key: epoch1_enc.as_deref().map(Vec::as_slice),
            reference_date,
            apply_member_additions,
        },
    )
    .map_err(|e| ("seed_error", e.to_string()))?;
    state.primary_doc_cache.clear();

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

#[inline(never)]
pub(crate) fn cmd_seed_local_sync_refusals<H: EngineHostCallbacks>(
    host: &H,
    state: &mut WasmEngineState,
    params: &Value,
) -> Result<Value, (&'static str, String)> {
    require_local_seeding_enabled(state)?;
    let organization_id = req_str(params, "organizationId")?;
    let root_id = req_str(params, "rootId")?;
    let target_folder_id = opt_str(params, "targetFolderId")?.unwrap_or(root_id);
    let signing_private_key = req_b64_secret(params, "signingPrivateKeyBase64")?;
    let include_local_sync_notice = opt_bool(params, "includeLocalSyncNotice", true)?;

    let mut storage = HostStoragePort::new(host);
    let clock = FixedClock(host.now_ms());
    let r = seed_sync_refusals_local(
        &mut storage,
        &clock,
        &SeedSyncRefusalsLocalInput {
            organization_id,
            root_id,
            target_folder_id,
            signing_private_key: &signing_private_key,
            include_local_sync_notice,
        },
    )
    .map_err(|e| ("seed_error", e.to_string()))?;
    state.primary_doc_cache.clear();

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

#[inline(never)]
pub(crate) fn cmd_seed_verify_local<H: EngineHostCallbacks>(
    host: &H,
    state: &WasmEngineState,
    params: &Value,
) -> Result<Value, (&'static str, String)> {
    let root_id = req_str(params, "rootId")?;
    let writer_user_id = req_str(params, "writerUserId")?;
    let signing_private_key = req_b64_secret(params, "signingPrivateKeyBase64")?;
    let epoch1_enc = parse_opt_b64_secret(params, "epoch1UserEncryptionSecretKeyBase64")?;
    let verify_folders_reference_date = opt_str(params, "verifyFoldersReferenceDate")?;
    let expect_member_additions = opt_bool(params, "expectMemberAdditions", false)?;
    let mut assets = parse_memory_assets(params)?;

    let mut blob_store = state.resolve_blob_encryption(params)?.open_store(host)?;
    let mut storage = HostStoragePort::new(host);
    let r = verify_seed_local(
        &mut storage,
        &mut blob_store,
        &mut assets,
        &VerifySeedLocalInput {
            root_id,
            writer_user_id,
            signing_private_key: &signing_private_key,
            epoch1_user_encryption_secret_key: epoch1_enc.as_deref().map(Vec::as_slice),
            verify_folders_reference_date,
            expect_member_additions,
        },
    )
    .map_err(|e| ("seed_verification_failed", e.to_string()))?;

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
