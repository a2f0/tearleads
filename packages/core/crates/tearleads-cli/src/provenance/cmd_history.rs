//! `tearleads history verify <doc> [--json]` command implementation.

use serde_json::Value;
use tearleads_engine::blobs::PureRustBulkCrypto;
use tearleads_engine::sync::VerifyDocumentHistoryParams;
use tearleads_host::keychain::KeychainBackend;

use super::document_session::with_document_session;
use super::format::{write_json_report, write_printable_lines};
use crate::args::{GlobalOptions, HistoryCommand};
use crate::error::CliError;
use crate::io_ctx::{CliEnv, CliIo, HttpPortFactory};
use crate::online_sync_keys::DOCUMENTS_APP_KIND;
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
    let (local_id, document_id, report) = with_document_session(
        env,
        global,
        target,
        tracer,
        io,
        |store, client, rng, mut doc| {
            let report = tracer.span("verify document history", || {
                doc.sync.executor.verify_document_history(
                    store.db_mut(),
                    client,
                    &PureRustBulkCrypto,
                    rng,
                    &mut doc.sync.held_citations,
                    VerifyDocumentHistoryParams {
                        app_kind: DOCUMENTS_APP_KIND,
                        local_id: &doc.local_id,
                        document_id: &doc.document_id,
                        now_iso: &doc.now_iso,
                    },
                )
            })?;
            Ok((doc.local_id, doc.document_id, report))
        },
    )?;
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
        write_json_report(io, report, "history report")?;
    } else {
        write_printable_lines(
            io,
            format_verify_report_lines(local_id, document_id, report),
        )?;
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
