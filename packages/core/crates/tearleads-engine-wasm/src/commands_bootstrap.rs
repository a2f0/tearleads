//! Local vault bootstrap (`bootstrapLocalRootContainer`), durable identity
//! account bindings (`getBoundUserId`, `setIdentityAccountBinding`), SQLite
//! diagnostics (`getDatabaseCharacteristics`), and local organization listing
//! (`listLocalOrganizations`) for `tearleads-engine-wasm`.

use std::collections::BTreeSet;

use serde_json::{Value, json};
use tearleads_client::persistence::projections::normalize_document_search_text;
use tearleads_client::ports::{SqlQuery, SqlValue, StoragePort as _};
use tearleads_client::repos::RepoError;
use tearleads_client::repos::containers::{
    ContainerRecord, get_container, list_all_containers, upsert_container,
};
use tearleads_client::repos::documents::{
    DocumentRecord, DocumentSyncFailure, get_document, upsert_document,
};
use tearleads_client::repos::history::{DocumentHistoryCheckpoint, save_history_checkpoint_cas};
use tearleads_client::repos::identity_pins::{
    IdentityPinProvenance, TrustedUserIdentityPin, get_bound_user_id_for_signing_key,
    upsert_trusted_user_identity_pin,
};
use tearleads_client::repos::org_ops::read_org_sync_pause_state;
use tearleads_client::repos::org_read_model::load_applied_org_read_model_cursor;
use tearleads_client::repos::run_in_savepoint;
use tearleads_client::repos::search::upsert_container_search_entry;
use tearleads_core::canonical::StringMap;
use tearleads_core::hash::sha256_bytes;
use tearleads_core::keying::base64::encode_canonical_base64;
use tearleads_core::pqc::{
    ML_DSA87_PUBLIC_KEY_BYTES, ML_KEM1024_PUBLIC_KEY_BYTES, ml_kem1024_is_valid_public_key,
};
use tearleads_engine::crdt::{
    create_document_with_peer_id, encode_base64, encode_version_vector, export_all_updates,
};
use tearleads_engine::editing::CONTAINER_METADATA_APP_KIND;
use tearleads_engine::sync::derive_record_peer_id as engine_derive_record_peer_id;
use tearleads_engine::sync::document_write::random_uuid_v4;
use tearleads_engine::sync::hex_lower;
use zeroize::Zeroize as _;

use crate::commands::{opt_str, req_str};
use crate::commands_queries::{sql_str, sql_u64};
use crate::host_bridge::{EngineHostCallbacks, HostRng, HostStoragePort, format_epoch_ms_iso};
use crate::remote_tape::req_b64_bytes;

const FTS5_SHADOW_SUFFIXES: [&str; 5] = ["_data", "_idx", "_content", "_docsize", "_config"];

fn is_virtual_table_sql(sql: &str) -> bool {
    let mut parts = sql.split_whitespace();
    parts
        .next()
        .is_some_and(|w| w.eq_ignore_ascii_case("CREATE"))
        && parts
            .next()
            .is_some_and(|w| w.eq_ignore_ascii_case("VIRTUAL"))
        && parts
            .next()
            .is_some_and(|w| w.eq_ignore_ascii_case("TABLE"))
}

fn ensure_container_metadata_doc<S: tearleads_client::ports::StoragePort + ?Sized>(
    tx: &mut S,
    container: &ContainerRecord,
    runtime_peer_seed: &str,
    user_id: Option<&str>,
    now_iso: &str,
) -> Result<(), RepoError> {
    // Only synthesize a local metadata doc for local-only containers. Synced
    // containers carry a server-assigned `metadata_document_id` whose history
    // must be pulled rather than forged with a placeholder local snapshot.
    if container.metadata_document_id.is_some() {
        return Ok(());
    }
    if get_document(tx, CONTAINER_METADATA_APP_KIND, &container.id)?.is_some() {
        return Ok(());
    }
    let peer_id = engine_derive_record_peer_id(runtime_peer_seed, user_id, &container.id, None)
        .map_err(|e| RepoError::InvalidInput(format!("failed to derive metadata peer id: {e}")))?;
    let doc = create_document_with_peer_id(peer_id)
        .map_err(|e| RepoError::InvalidInput(format!("failed to create metadata doc: {e}")))?;
    let map = doc.get_map("container");
    let display = container
        .display_name
        .as_deref()
        .filter(|s| !s.is_empty())
        .unwrap_or("/");
    map.insert("name", display)
        .map_err(|e| RepoError::InvalidInput(format!("failed to insert container name: {e}")))?;
    doc.commit();
    let mut all_updates = export_all_updates(&doc)
        .map_err(|e| RepoError::InvalidInput(format!("failed to export metadata updates: {e}")))?;
    let snapshot_b64 = encode_base64(&all_updates);
    all_updates.zeroize();
    let end_vv = encode_version_vector(&doc);
    let record = DocumentRecord {
        app_kind: CONTAINER_METADATA_APP_KIND.to_owned(),
        local_id: container.id.clone(),
        document_id: container.metadata_document_id.clone(),
        access_epoch: 1,
        access_state_hash: None,
        effective_access_level: container.effective_access_level.clone(),
        last_commit_lsn: None,
        pending_base_version: Some(end_vv.clone()),
        pull_continuation: None,
        peer_salt: None,
        committed_version: None,
        recovery_generation: 0,
        recovery_document_id: None,
        snapshot_end_version: end_vv.clone(),
        restored_from_backup: false,
        sync_failure: DocumentSyncFailure::None,
        updated_at: now_iso.to_owned(),
    };
    let cp = DocumentHistoryCheckpoint {
        app_kind: CONTAINER_METADATA_APP_KIND.to_owned(),
        local_id: container.id.clone(),
        snapshot: snapshot_b64,
        end_version_vector: end_vv,
        revision: now_iso.to_owned(),
        updated_at: now_iso.to_owned(),
    };
    let _ = upsert_document(tx, &record)?;
    let _ = save_history_checkpoint_cas(tx, &cp, None)?;
    Ok(())
}

/// Idempotently ensures a local root container (`parent_id IS NULL`, no
/// `system_slot`) and (for local-only roots) its `container-metadata` document.
/// Honors explicit `containerId` and `organizationId` (defaulting to `""`).
#[inline(never)]
pub(crate) fn cmd_bootstrap_local_root_container<H: EngineHostCallbacks>(
    host: &H,
    params: &Value,
) -> Result<Value, (&'static str, String)> {
    let explicit_id = opt_str(params, "containerId")?.map(str::to_owned);
    let explicit_org_id = opt_str(params, "organizationId")?.map(str::to_owned);
    let explicit_peer_seed = opt_str(params, "runtimePeerSeed")?.map(str::to_owned);
    let user_id = opt_str(params, "userId")?.map(str::to_owned);
    let target_org_id = explicit_org_id.as_deref().unwrap_or("");
    let now_iso = format_epoch_ms_iso(host.now_ms());
    let mut storage = HostStoragePort::new(host);
    let mut rng = HostRng::new(host);
    let runtime_peer_seed = match explicit_peer_seed {
        Some(seed) => seed,
        None => random_uuid_v4(&mut rng).map_err(crate::cmd_errors::rng_err)?,
    };
    let candidate_id = match explicit_id.as_ref() {
        Some(id) => id.clone(),
        None => random_uuid_v4(&mut rng).map_err(crate::cmd_errors::rng_err)?,
    };
    let (container_id, created) = run_in_savepoint(&mut storage, "bootstrap_local_root", |tx| {
        if let Some(ref req_id) = explicit_id {
            if let Some(existing) = get_container(tx, req_id)? {
                if existing.parent_id.is_some()
                    || existing
                        .system_slot
                        .as_deref()
                        .is_some_and(|s| !s.is_empty())
                {
                    return Err(RepoError::InvalidInput(format!(
                        "container '{req_id}' is not a root container"
                    )));
                }
                if let Some(ref req_org) = explicit_org_id
                    && existing.organization_id != *req_org
                {
                    return Err(RepoError::InvalidInput(format!(
                        "container '{req_id}' belongs to organization '{}', not '{req_org}'",
                        existing.organization_id
                    )));
                }
                ensure_container_metadata_doc(
                    tx,
                    &existing,
                    &runtime_peer_seed,
                    user_id.as_deref(),
                    &now_iso,
                )?;
                return Ok((existing.id, false));
            }
        } else {
            let containers = list_all_containers(tx)?;
            if let Some(existing) = containers.iter().find(|c| {
                c.parent_id.is_none()
                    && c.system_slot.as_deref().is_none_or(str::is_empty)
                    && c.organization_id == target_org_id
            }) {
                ensure_container_metadata_doc(
                    tx,
                    existing,
                    &runtime_peer_seed,
                    user_id.as_deref(),
                    &now_iso,
                )?;
                return Ok((existing.id.clone(), false));
            }
        }
        let record = ContainerRecord {
            id: candidate_id.clone(),
            organization_id: target_org_id.to_owned(),
            parent_id: None,
            metadata_document_id: None,
            system_slot: None,
            display_name: Some("/".to_owned()),
            icon: None,
            effective_access_level: "admin".to_owned(),
            root_lane_member: true,
            local_created_at: now_iso.clone(),
            local_updated_at: now_iso.clone(),
            server_created_at: None,
            server_updated_at: None,
        };
        upsert_container(tx, &record)?;
        let normalized = normalize_document_search_text("/", 512);
        upsert_container_search_entry(tx, &record.id, "/", &normalized)?;
        ensure_container_metadata_doc(
            tx,
            &record,
            &runtime_peer_seed,
            user_id.as_deref(),
            &now_iso,
        )?;
        Ok((record.id, true))
    })
    .map_err(|e| match e {
        RepoError::InvalidInput(msg) => ("invalid_params", msg),
        other => ("repo_error", other.to_string()),
    })?;

    Ok(json!({
        "containerId": container_id,
        "created": created,
    }))
}

/// Reads the pinned `userId` bound to `(identityTrustDomain, signingKeyFingerprint)`.
#[inline(never)]
pub(crate) fn cmd_get_bound_user_id<H: EngineHostCallbacks>(
    host: &H,
    params: &Value,
) -> Result<Value, (&'static str, String)> {
    let trust_domain = req_str(params, "identityTrustDomain")?;
    let signing_fp = req_str(params, "signingKeyFingerprint")?;
    let mut storage = HostStoragePort::new(host);
    let user_id = get_bound_user_id_for_signing_key(&mut storage, trust_domain, signing_fp)
        .map_err(crate::cmd_errors::repo_err)?;
    Ok(json!({ "userId": user_id }))
}

/// Persists (or monotonically upgrades provenance of) a verified immutable
/// identity-account binding in `trusted_user_identity_pins`, rejecting key or
/// reverse-binding equivocation.
#[inline(never)]
pub(crate) fn cmd_set_identity_account_binding<H: EngineHostCallbacks>(
    host: &H,
    params: &Value,
) -> Result<Value, (&'static str, String)> {
    let trust_domain = req_str(params, "identityTrustDomain")?;
    let user_id = req_str(params, "userId")?;
    let signing_pk = req_b64_bytes(params, "signingPublicKeyBase64")?;
    if signing_pk.len() != ML_DSA87_PUBLIC_KEY_BYTES {
        return Err((
            "invalid_params",
            format!("signingPublicKeyBase64 must decode to {ML_DSA87_PUBLIC_KEY_BYTES} bytes"),
        ));
    }
    let enc_pk = req_b64_bytes(params, "encapsulationPublicKeyBase64")?;
    if enc_pk.len() != ML_KEM1024_PUBLIC_KEY_BYTES || !ml_kem1024_is_valid_public_key(&enc_pk) {
        return Err(crate::cmd_errors::err_msg(
            "invalid_params",
            "encapsulationPublicKeyBase64 is not a valid ML-KEM-1024 public key",
        ));
    }
    let provenance_raw = opt_str(params, "provenance")?.unwrap_or("self");
    let provenance = IdentityPinProvenance::parse(provenance_raw).ok_or_else(|| {
        (
            "invalid_params",
            format!("unsupported identity pin provenance '{provenance_raw}'"),
        )
    })?;
    let now_iso = format_epoch_ms_iso(host.now_ms());
    let first_seen_at = opt_str(params, "firstSeenAt")?.unwrap_or(&now_iso);
    let pin = TrustedUserIdentityPin {
        identity_trust_domain: trust_domain.to_owned(),
        user_id: user_id.to_owned(),
        format_version: 1,
        signing_suite: "ML-DSA-87".to_owned(),
        signing_public_key: encode_canonical_base64(&signing_pk),
        signing_key_fingerprint: hex_lower(&sha256_bytes(&signing_pk)),
        encapsulation_suite: "ML-KEM-1024".to_owned(),
        encapsulation_public_key: encode_canonical_base64(&enc_pk),
        encapsulation_key_fingerprint: hex_lower(&sha256_bytes(&enc_pk)),
        first_seen_at: first_seen_at.to_owned(),
        provenance,
    };
    let mut storage = HostStoragePort::new(host);
    let saved = upsert_trusted_user_identity_pin(&mut storage, &pin).map_err(|e| match e {
        RepoError::EquivocationDetected { .. } => ("equivocation_detected", e.to_string()),
        other => ("repo_error", other.to_string()),
    })?;
    Ok(json!({
        "identityTrustDomain": saved.identity_trust_domain,
        "userId": saved.user_id,
        "signingKeyFingerprint": saved.signing_key_fingerprint,
        "encapsulationKeyFingerprint": saved.encapsulation_key_fingerprint,
        "provenance": saved.provenance.as_str(),
        "firstSeenAt": saved.first_seen_at,
    }))
}

/// Inspects `sqlite_master` (`type = 'table'`, excluding `sqlite_%`, virtual
/// tables, and FTS5 shadow tables) and counts rows per regular table.
#[inline(never)]
pub(crate) fn cmd_get_database_characteristics<H: EngineHostCallbacks>(
    host: &H,
) -> Result<Value, (&'static str, String)> {
    let mut storage = HostStoragePort::new(host);
    let catalog = storage
        .exec(&SqlQuery {
            sql: "SELECT name, sql FROM sqlite_master \
                  WHERE type = 'table' AND name NOT LIKE 'sqlite_%' \
                  ORDER BY name ASC"
                .to_owned(),
            bindings: Vec::new(),
        })
        .map_err(crate::cmd_errors::repo_err)?;

    let mut shadow_names = BTreeSet::new();
    let mut regular_names = Vec::with_capacity(catalog.rows.len());
    for row in &catalog.rows {
        let Some(SqlValue::Text(name)) = row.columns.get("name") else {
            continue;
        };
        if let Some(SqlValue::Text(sql)) = row.columns.get("sql")
            && is_virtual_table_sql(sql)
        {
            for suffix in FTS5_SHADOW_SUFFIXES {
                shadow_names.insert(format!("{name}{suffix}"));
            }
            continue;
        }
        regular_names.push(name.clone());
    }

    let mut tables = Vec::new();
    let mut total_row_count: u64 = 0;
    for name in regular_names {
        if shadow_names.contains(&name) {
            continue;
        }
        let escaped = name.replace('"', "\"\"");
        let count_res = storage
            .exec(&SqlQuery {
                sql: format!(r#"SELECT COUNT(*) AS cnt FROM "{escaped}""#),
                bindings: Vec::new(),
            })
            .map_err(crate::cmd_errors::repo_err)?;
        let row_count = count_res.rows.first().map_or(0, |r| sql_u64(r, "cnt"));
        total_row_count = total_row_count.saturating_add(row_count);
        tables.push(json!({
            "name": name,
            "rowCount": row_count,
        }));
    }

    Ok(json!({
        "tableCount": tables.len(),
        "totalRowCount": total_row_count,
        "tables": tables,
    }))
}

#[derive(Default)]
struct LocalOrgEntry {
    profile_document_id: Option<String>,
    member_group_id: Option<String>,
    organization_state_version: Option<i64>,
    organization_key_epoch: Option<i64>,
    organization_member_count: Option<i64>,
    updated_at: Option<String>,
    container_count: u64,
}

/// Lists all organizations visible in local SQLite (`organization_read_model_state`,
/// `containers`, `organization_founders`, `organization_sync_pauses`).
#[inline(never)]
pub(crate) fn cmd_list_local_organizations<H: EngineHostCallbacks>(
    host: &H,
    params: &Value,
) -> Result<Value, (&'static str, String)> {
    let requester_user_id = opt_str(params, "requesterUserId")?;
    let mut storage = HostStoragePort::new(host);
    let pauses = read_org_sync_pause_state(&mut storage).map_err(crate::cmd_errors::repo_err)?;
    let mut orgs: StringMap<LocalOrgEntry> = StringMap::new();

    let rm_rows = storage
        .exec(&SqlQuery {
            sql: r#"SELECT organization_id, profile_document_id, member_group_id,
                           organization_state_version, organization_key_epoch,
                           organization_member_count, updated_at
                    FROM "organization_read_model_state""#
                .to_owned(),
            bindings: Vec::new(),
        })
        .map_err(crate::cmd_errors::repo_err)?;
    for row in &rm_rows.rows {
        let Some(org_id) = sql_str(row, "organization_id") else {
            continue;
        };
        let get_i = |k: &str| match row.columns.get(k) {
            Some(SqlValue::Integer(n)) => Some(*n),
            _ => None,
        };
        if let Some(entry) = orgs.get_or_insert_with(&org_id, LocalOrgEntry::default) {
            entry.profile_document_id = sql_str(row, "profile_document_id");
            entry.member_group_id = sql_str(row, "member_group_id");
            entry.organization_state_version = get_i("organization_state_version");
            entry.organization_key_epoch = get_i("organization_key_epoch");
            entry.organization_member_count = get_i("organization_member_count");
            entry.updated_at = sql_str(row, "updated_at");
        }
    }

    let ctr_rows = storage
        .exec(&SqlQuery {
            sql: r#"SELECT organization_id, COUNT(*) AS cnt
                    FROM "containers"
                    WHERE organization_id <> ''
                    GROUP BY organization_id"#
                .to_owned(),
            bindings: Vec::new(),
        })
        .map_err(crate::cmd_errors::repo_err)?;
    for row in &ctr_rows.rows {
        if let Some(org_id) = sql_str(row, "organization_id")
            && let Some(entry) = orgs.get_or_insert_with(&org_id, LocalOrgEntry::default)
        {
            entry.container_count = sql_u64(row, "cnt");
        }
    }

    let founder_rows = storage
        .exec(&SqlQuery {
            sql:
                r#"SELECT organization_id FROM "organization_founders" WHERE organization_id <> ''"#
                    .to_owned(),
            bindings: Vec::new(),
        })
        .map_err(crate::cmd_errors::repo_err)?;
    for row in &founder_rows.rows {
        if let Some(org_id) = sql_str(row, "organization_id") {
            let _ = orgs.get_or_insert_with(&org_id, LocalOrgEntry::default);
        }
    }
    for paused_org in &pauses.paused {
        if !paused_org.is_empty() {
            let _ = orgs.get_or_insert_with(paused_org, LocalOrgEntry::default);
        }
    }

    let mut out = Vec::with_capacity(orgs.len());
    for (org_id, entry) in orgs.into_sorted_vec() {
        let applied_cursor = if let Some(uid) = requester_user_id {
            load_applied_org_read_model_cursor(&mut storage, &org_id, uid)
                .map_err(crate::cmd_errors::repo_err)?
        } else {
            None
        };
        out.push(json!({
            "organizationId": org_id,
            "paused": pauses.paused.contains(&org_id),
            "profileDocumentId": entry.profile_document_id,
            "memberGroupId": entry.member_group_id,
            "organizationStateVersion": entry.organization_state_version,
            "organizationKeyEpoch": entry.organization_key_epoch,
            "organizationMemberCount": entry.organization_member_count,
            "containerCount": entry.container_count,
            "appliedCursor": applied_cursor,
            "updatedAt": entry.updated_at,
        }));
    }
    Ok(json!({ "organizations": out }))
}
