//! `tearleads history verify <doc> [--json]` command implementation.

use serde_json::Value;
use tearleads_client::ports::{RngPort, StoragePort};
use tearleads_client::repos::documents::{find_document_by_server_id, get_document};
use tearleads_engine::blobs::PureRustBulkCrypto;
use tearleads_engine::crdt::derive_peer_id;
use tearleads_engine::sync::VerifyDocumentHistoryParams;
use tearleads_host::keychain::KeychainBackend;
use tearleads_host::vfs::{VfsEntryKind, vfs_stat};

use crate::args::{GlobalOptions, HistoryCommand};
use crate::error::CliError;
use crate::io_ctx::{
    CliEnv, CliIo, HttpPortFactory, open_sync_account_store, printable, resolve_api_origin,
    resolve_credential, with_authenticated_session,
};
use crate::online_sync::{OnlineSyncMode, OnlineSyncParams, sync_account_online};
use crate::online_sync_keys::{CliSyncSession, DOCUMENTS_APP_KIND};
use crate::online_sync_orgs::{
    fetch_organization_memberships, select_target_organizations,
    sync_principal_and_unwrap_with_refusals,
};
use crate::trace::Tracer;

/// Executes `tearleads history <subcommand>`.
///
/// # Errors
/// Returns [`CliError`] on credential, lookup, network, crypto, or verification failure
/// (including non-zero exit when the verified report reports `mismatch` or `unavailable`).
pub(crate) fn run_history<K: KeychainBackend, F: HttpPortFactory, I: CliIo>(
    env: &mut CliEnv<K, F>,
    global: &GlobalOptions,
    sub: &HistoryCommand,
    tracer: &Tracer,
    io: &mut I,
) -> Result<(), CliError> {
    match sub {
        HistoryCommand::Verify { target, json } => {
            run_history_verify(env, global, target, *json, tracer, io)
        }
    }
}

fn run_history_verify<K: KeychainBackend, F: HttpPortFactory, I: CliIo>(
    env: &mut CliEnv<K, F>,
    global: &GlobalOptions,
    target: &str,
    json_out: bool,
    tracer: &Tracer,
    io: &mut I,
) -> Result<(), CliError> {
    let cred = resolve_credential(env, global, io)?;
    let api_origin = resolve_api_origin(env, global).to_owned();
    let expected_uid = cred.saved.as_ref().map(|s| s.user_id.clone());
    let now_iso = env.clock.now_iso();
    let mut store = open_sync_account_store(env, global, &cred)?;

    let res = with_authenticated_session(
        env,
        &api_origin,
        &cred.derived,
        expected_uid.as_deref(),
        tracer,
        io,
        |client, auth, rng| {
            let (local_id, document_id) = ensure_history_doc_target(
                &mut store,
                client,
                rng,
                (
                    global,
                    &cred.derived,
                    &auth.session.user_id,
                    target,
                    &now_iso,
                ),
                tracer,
            )?;
            let mut peer_seed = [0_u8; 32];
            rng.fill_bytes(&mut peer_seed)
                .map_err(|e| CliError::Runtime(e.to_string()))?;
            let own_peer_id = derive_peer_id(&peer_seed);
            let crypto = PureRustBulkCrypto;
            let mut session = tracer.span("sync device chain", || {
                CliSyncSession::bootstrap(
                    store.db_mut(),
                    client,
                    &crypto,
                    crate::online_sync_keys::BootstrapSessionParams {
                        derived: &cred.derived,
                        own_user_id: &auth.session.user_id,
                        organization_id: "",
                        own_peer_id,
                        now_iso: &now_iso,
                    },
                )
            })?;
            let selected = tracer.span("read memberships", || {
                let memberships = fetch_organization_memberships(client)?;
                select_target_organizations(&memberships, global.org.as_deref())
            })?;
            tracer.span("sync principal policies", || {
                for membership in &selected.selected {
                    sync_principal_and_unwrap_with_refusals(
                        &mut session,
                        store.db_mut(),
                        client,
                        crate::online_sync_orgs::PrincipalSyncTarget::organization(
                            &membership.organization_id,
                        ),
                        &now_iso,
                        None,
                    )?;
                }
                Ok::<(), CliError>(())
            })?;
            let report = tracer.span("verify document history", || {
                session.executor.verify_document_history(
                    store.db_mut(),
                    client,
                    &crypto,
                    rng,
                    &mut session.held_citations,
                    VerifyDocumentHistoryParams {
                        app_kind: DOCUMENTS_APP_KIND,
                        local_id: &local_id,
                        document_id: &document_id,
                        now_iso: &now_iso,
                    },
                )
            })?;
            Ok((local_id, document_id, report))
        },
    );
    store.close_now();
    let (local_id, document_id, report) = res?;
    emit_and_check_verify_report(&local_id, &document_id, &report, json_out, io)
}

fn emit_and_check_verify_report<I: CliIo>(
    local_id: &str,
    document_id: &str,
    report: &Value,
    json_out: bool,
    io: &mut I,
) -> Result<(), CliError> {
    if json_out {
        let encoded = serde_json::to_string_pretty(report)
            .map_err(|e| CliError::Runtime(format!("failed to serialize history report: {e}")))?;
        io.write_stdout_line(&encoded)?;
    } else {
        for line in format_verify_report_lines(local_id, document_id, report) {
            io.write_stdout_line(&printable(&line))?;
        }
    }
    let status = report
        .get("status")
        .and_then(Value::as_str)
        .unwrap_or("unknown");
    if status == "verified" {
        return Ok(());
    }
    let reason = report
        .get("reason")
        .and_then(Value::as_str)
        .unwrap_or(status);
    Err(CliError::Runtime(format!(
        "history verification for {document_id} did not pass (status={status}, reason={reason})"
    )))
}

pub(super) fn ensure_history_doc_target<
    H: tearleads_client::ports::HttpPort + ?Sized,
    K: tearleads_client::ports::ClockPort + ?Sized,
    R: RngPort + ?Sized,
>(
    store: &mut tearleads_host::account_store::NativeAccountStore,
    client: &mut tearleads_engine::sync::http::SyncHttpClient<'_, H, K>,
    rng: &mut R,
    (global, derived, user_id, target, now_iso): (
        &GlobalOptions,
        &crate::io_ctx::DerivedIdentity,
        &str,
        &str,
        &str,
    ),
    tracer: &Tracer,
) -> Result<(String, String), CliError> {
    if !global.ephemeral
        && let Ok(found) = resolve_history_doc_target(store.db_mut(), target)
    {
        return Ok(found);
    }
    let _ = sync_account_online(
        store,
        client,
        rng,
        &OnlineSyncParams {
            user_id,
            derived,
            requested_org_id: global.org.as_deref(),
            mode: OnlineSyncMode::FullBackup {
                include_blobs: false,
            },
            now_iso,
        },
        tracer,
    )?;
    resolve_history_doc_target(store.db_mut(), target)
}

fn resolve_history_doc_target<S: StoragePort + ?Sized>(
    storage: &mut S,
    target: &str,
) -> Result<(String, String), CliError> {
    let trimmed = target.trim();
    if trimmed.is_empty() {
        return Err(CliError::Usage(
            "document target cannot be empty".to_owned(),
        ));
    }
    if trimmed.starts_with('/') {
        let attr = vfs_stat(storage, trimmed)?;
        if attr.kind != VfsEntryKind::File || attr.entity_id.contains(':') {
            return Err(CliError::Usage(format!(
                "'{trimmed}' is not a document VFS path"
            )));
        }
        let doc = get_document(storage, DOCUMENTS_APP_KIND, &attr.entity_id)?.ok_or_else(|| {
            CliError::Runtime(format!("document '{trimmed}' not found in local store"))
        })?;
        let doc_id = doc.document_id.filter(|s| !s.is_empty()).ok_or_else(|| {
            CliError::Runtime(format!(
                "document '{}' has not been synced to the server yet",
                doc.local_id
            ))
        })?;
        return Ok((doc.local_id, doc_id));
    }
    if let Some(doc) = get_document(storage, DOCUMENTS_APP_KIND, trimmed)? {
        let doc_id = doc.document_id.filter(|s| !s.is_empty()).ok_or_else(|| {
            CliError::Runtime(format!(
                "document '{}' has not been synced to the server yet",
                doc.local_id
            ))
        })?;
        return Ok((doc.local_id, doc_id));
    }
    if let Some(doc) = find_document_by_server_id(storage, DOCUMENTS_APP_KIND, trimmed)? {
        return Ok((doc.local_id, trimmed.to_owned()));
    }
    Err(CliError::Runtime(format!(
        "document '{trimmed}' was not found in the local store"
    )))
}

fn format_verify_report_lines(local_id: &str, document_id: &str, report: &Value) -> Vec<String> {
    let status = report
        .get("status")
        .and_then(Value::as_str)
        .unwrap_or("unknown");
    let served = report
        .get("servedUpdateCount")
        .and_then(Value::as_u64)
        .unwrap_or(0);
    let voided = report
        .get("voidUpdateCount")
        .and_then(Value::as_u64)
        .unwrap_or(0);
    let mut lines = vec![
        format!("status        {status}"),
        format!("local_id      {local_id}"),
        format!("document_id   {document_id}"),
        format!("served_count  {served}"),
        format!("void_count    {voided}"),
    ];
    if let Some(reason) = report.get("reason").and_then(Value::as_str) {
        lines.push(format!("reason        {reason}"));
    }
    if let Some(ahead) = report.get("serverAhead").and_then(Value::as_bool) {
        lines.push(format!("server_ahead  {ahead}"));
    }
    if let Some(ranges) = report.get("ranges").and_then(Value::as_array) {
        lines.push(format!("ranges ({}):", ranges.len()));
        for r in ranges {
            let peer = r.get("peerId").and_then(Value::as_str).unwrap_or("-");
            let start = r.get("startCounter").and_then(Value::as_i64).unwrap_or(0);
            let end = r.get("endCounter").and_then(Value::as_i64).unwrap_or(0);
            let auth = r
                .get("authorityKind")
                .and_then(Value::as_str)
                .unwrap_or("-");
            let user = r.get("writerUserId").and_then(Value::as_str).unwrap_or("-");
            let signed_at = r.get("signedAt").and_then(Value::as_str).unwrap_or("-");
            lines.push(format!(
                "  peer {peer} [{start}..{end})  {auth}  {user}  {signed_at}"
            ));
        }
    }
    lines
}
