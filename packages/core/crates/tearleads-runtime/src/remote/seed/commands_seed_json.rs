//! Test-only JSON command wrappers for `commands_seed`.

use serde_json::{Map, Value};
use tearleads_core::keying::base64::decode_canonical_base64;
use tearleads_engine::seed::spec::MemoryAssetSource;
use zeroize::Zeroizing;

use crate::commands::{opt_bool, opt_str, req_str};
use crate::host_bridge::EngineHostCallbacks;
use crate::remote::remote_tape::req_b64_secret;
use crate::session_state::WasmEngineState;

use super::{
    SeedLocalCommonCore, build_memory_assets_raw, seed_local_continuity_core,
    seed_local_sync_refusals_core, seed_verify_local_core,
};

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

type BlobOverrideOwned = (Zeroizing<Vec<u8>>, String);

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
