//! `tearleads provenance export` and offline `tearleads provenance verify`
//! commands for strict-witnessed `.tlproof` v1 bundles (`#4643` Phase 5).

use std::fs::{self, OpenOptions};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};

use serde_json::Value;
use tearleads_core::provenance::MAX_PROVENANCE_BUNDLE_BYTES;
use tearleads_engine::blobs::PureRustBulkCrypto;
use tearleads_engine::provenance::{
    ExportDocumentProvenanceParams, VerifiedProvenanceBundleReport,
    verify_provenance_bundle_offline, verify_provenance_report_to_json,
};
use tearleads_host::keychain::KeychainBackend;

use super::document_session::with_document_session;
use super::format::{write_json_report, write_printable_lines};
use crate::args::{GlobalOptions, ProvenanceCommand};
use crate::error::CliError;
use crate::io_ctx::{CliEnv, CliIo, HttpPortFactory, printable};
use crate::trace::Tracer;

/// Executes `tearleads provenance <subcommand>`.
///
/// # Errors
/// Returns [`CliError`] on file I/O, lookup, network, crypto, witnessing, or
/// offline `.tlproof` verification refusal.
pub(crate) fn run_provenance<K: KeychainBackend, F: HttpPortFactory, I: CliIo>(
    env: &mut CliEnv<K, F>,
    global: &GlobalOptions,
    sub: &ProvenanceCommand,
    tracer: &Tracer,
    io: &mut I,
) -> Result<(), CliError> {
    match sub {
        ProvenanceCommand::Verify {
            bundle,
            trust_manifest,
            json,
        } => run_provenance_verify(bundle, trust_manifest.as_deref(), *json, io),
        ProvenanceCommand::Export {
            target,
            output,
            trust_manifest,
            force,
            json,
        } => run_provenance_export(
            env,
            global,
            &ProvenanceExportArgs {
                target,
                output_path: output,
                trust_manifest_path: trust_manifest.as_deref(),
                force: *force,
                json_out: *json,
            },
            tracer,
            io,
        ),
    }
}

struct ProvenanceExportArgs<'a> {
    target: &'a str,
    output_path: &'a Path,
    trust_manifest_path: Option<&'a Path>,
    force: bool,
    json_out: bool,
}

const MAX_TRUST_MANIFEST_BYTES: u64 = 4 * 1024 * 1024;

fn read_bounded_utf8_file(path: &Path, label: &str, max_bytes: u64) -> Result<String, CliError> {
    let meta = fs::metadata(path).map_err(|err| {
        CliError::Runtime(format!(
            "failed to read {label} '{}': {err}",
            path.display()
        ))
    })?;
    if meta.len() > max_bytes {
        return Err(CliError::Runtime(format!(
            "{label} '{}' exceeds maximum allowed size ({} > {max_bytes} bytes)",
            path.display(),
            meta.len()
        )));
    }
    fs::read_to_string(path).map_err(|err| {
        CliError::Runtime(format!(
            "failed to read {label} '{}': {err}",
            path.display()
        ))
    })
}

static TMP_FILE_COUNTER: AtomicU64 = AtomicU64::new(0);

fn sibling_temp_path(target: &Path, attempt: u64) -> PathBuf {
    let file_name = target
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("bundle");
    let pid = std::process::id();
    let seq = TMP_FILE_COUNTER.fetch_add(1, Ordering::Relaxed);
    let tmp_name = format!(".{file_name}.tlproof.tmp.{pid}.{seq}.{attempt}");
    target
        .parent()
        .map_or_else(|| PathBuf::from(&tmp_name), |p| p.join(&tmp_name))
}

fn create_new_0600(path: &Path) -> std::io::Result<fs::File> {
    let mut opts = OpenOptions::new();
    opts.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        opts.mode(0o600);
    }
    opts.open(path)
}

/// Writes and syncs `contents` to the just-created `file`, removing `path` on failure.
fn write_synced(mut file: fs::File, path: &Path, contents: &str) -> std::io::Result<()> {
    let write_res = file
        .write_all(contents.as_bytes())
        .and_then(|()| file.sync_all());
    drop(file);
    if write_res.is_err() {
        let _ = fs::remove_file(path);
    }
    write_res
}

fn overwrite_refusal(path: &Path) -> CliError {
    CliError::Runtime(format!(
        "refusing to overwrite existing file '{}' (pass --force to overwrite)",
        path.display()
    ))
}

fn bundle_write_error(path: &Path, err: &std::io::Error) -> CliError {
    CliError::Runtime(format!(
        "failed to write provenance bundle '{}': {err}",
        path.display()
    ))
}

fn create_sibling_temp_file(target: &Path) -> Result<(PathBuf, fs::File), CliError> {
    for attempt in 0..16_u64 {
        let candidate = sibling_temp_path(target, attempt);
        match create_new_0600(&candidate) {
            Ok(file) => return Ok((candidate, file)),
            Err(err) if err.kind() == std::io::ErrorKind::AlreadyExists => {}
            Err(err) => return Err(bundle_write_error(target, &err)),
        }
    }
    Err(CliError::Runtime(format!(
        "failed to allocate temporary file for provenance bundle '{}'",
        target.display()
    )))
}

pub(crate) fn write_bundle_file(path: &Path, contents: &str, force: bool) -> Result<(), CliError> {
    if !force && path.exists() {
        return Err(overwrite_refusal(path));
    }
    let (tmp_path, file) = create_sibling_temp_file(path)?;
    write_synced(file, &tmp_path, contents).map_err(|err| bundle_write_error(path, &err))?;
    let publish_res = if force {
        fs::rename(&tmp_path, path)
    } else {
        let link_res = fs::hard_link(&tmp_path, path);
        let _ = fs::remove_file(&tmp_path);
        match link_res {
            Err(err)
                if matches!(
                    err.kind(),
                    std::io::ErrorKind::Unsupported
                        | std::io::ErrorKind::CrossesDevices
                        | std::io::ErrorKind::PermissionDenied
                ) =>
            {
                create_new_0600(path).and_then(|file| write_synced(file, path, contents))
            }
            other => other,
        }
    };
    publish_res.map_err(|err| {
        let _ = fs::remove_file(&tmp_path);
        if err.kind() == std::io::ErrorKind::AlreadyExists {
            overwrite_refusal(path)
        } else {
            bundle_write_error(path, &err)
        }
    })
}

/// 100% offline verification — touches zero keychain, SQLite store, or network.
fn run_provenance_verify<I: CliIo>(
    bundle_path: &Path,
    trust_manifest_path: Option<&Path>,
    json_out: bool,
    io: &mut I,
) -> Result<(), CliError> {
    let bundle_json = read_bounded_utf8_file(
        bundle_path,
        "provenance bundle",
        MAX_PROVENANCE_BUNDLE_BYTES as u64,
    )?;
    let trust_manifest_json = trust_manifest_path
        .map(|p| read_bounded_utf8_file(p, "trust manifest", MAX_TRUST_MANIFEST_BYTES))
        .transpose()?;
    let report =
        verify_provenance_bundle_offline(&bundle_json, trust_manifest_json.as_deref(), None, true)?;
    emit_verified_report(&report, json_out, io)
}

fn run_provenance_export<K: KeychainBackend, F: HttpPortFactory, I: CliIo>(
    env: &mut CliEnv<K, F>,
    global: &GlobalOptions,
    args: &ProvenanceExportArgs<'_>,
    tracer: &Tracer,
    io: &mut I,
) -> Result<(), CliError> {
    let ProvenanceExportArgs {
        target,
        output_path,
        trust_manifest_path,
        force,
        json_out,
    } = *args;
    if !force && output_path.exists() {
        return Err(overwrite_refusal(output_path));
    }
    let trust_manifest_json = trust_manifest_path
        .map(|p| read_bounded_utf8_file(p, "trust manifest", MAX_TRUST_MANIFEST_BYTES))
        .transpose()?;
    let (document_id, exported) = with_document_session(
        env,
        global,
        target,
        tracer,
        io,
        |store, client, rng, mut doc| {
            let exported = tracer.span("export provenance bundle", || {
                doc.sync.executor.export_document_provenance(
                    store.db_mut(),
                    client,
                    &PureRustBulkCrypto,
                    rng,
                    &mut doc.sync.held_citations,
                    ExportDocumentProvenanceParams {
                        document_id: &doc.document_id,
                        trust_manifest_json: trust_manifest_json.as_deref(),
                        now_iso: &doc.now_iso,
                    },
                )
            })?;
            Ok((doc.document_id, exported))
        },
    )?;
    write_and_emit_export_result(&document_id, &exported, output_path, force, json_out, io)
}

fn write_and_emit_export_result<I: CliIo>(
    document_id: &str,
    exported: &Value,
    output_path: &Path,
    force: bool,
    json_out: bool,
    io: &mut I,
) -> Result<(), CliError> {
    let bundle_json = exported
        .get("bundleJson")
        .and_then(Value::as_str)
        .ok_or_else(|| CliError::Runtime("export result missing bundleJson".to_owned()))?;
    write_bundle_file(output_path, bundle_json, force)?;
    io.write_stderr_line(&printable(
        "warning: .tlproof contains plaintext document history and epoch content encryption keys; store and share carefully",
    ))?;
    if json_out {
        let out = serde_json::json!({
            "status": "exported",
            "documentId": document_id,
            "outputPath": output_path.display().to_string(),
            "byteLength": bundle_json.len(),
            "report": exported.get("report").cloned().unwrap_or(Value::Null),
        });
        write_json_report(io, &out, "export summary")
    } else {
        write_printable_lines(
            io,
            vec![
                format!(
                    "exported      {} ({} bytes)",
                    output_path.display(),
                    bundle_json.len()
                ),
                format!("document_id   {document_id}"),
            ],
        )
    }
}

fn emit_verified_report<I: CliIo>(
    report: &VerifiedProvenanceBundleReport,
    json_out: bool,
    io: &mut I,
) -> Result<(), CliError> {
    if json_out {
        let val = verify_provenance_report_to_json(report);
        return write_json_report(io, &val, "provenance report");
    }
    let status_line = if report.used_embedded_trust_manifest {
        "status           verified_unpinned (UNPINNED — embedded trust manifest; pass --trust-manifest)"
    } else {
        "status           verified"
    };
    let trust_source = if report.used_embedded_trust_manifest {
        "embedded (unpinned — pass --trust-manifest for external anchor)"
    } else {
        "pinned (--trust-manifest)"
    };
    let mut lines = vec![
        status_line.to_owned(),
        format!("document_id      {}", report.document_id),
        format!("organization_id  {}", report.organization_id),
        format!("api_origin       {}", report.api_origin),
        format!("exported_at      {}", report.exported_at),
        format!("trust_manifest   {trust_source}"),
        "writer_acl       not evaluated offline (signatures, revocations, and witnessed log inclusion only)".to_owned(),
        format!("verified_leaves  {}", report.verified_leaf_count),
        format!(
            "replayed_loro    {} peer(s), {} op(s)",
            report.replayed_peer_count, report.replayed_op_count
        ),
    ];
    if let Some(last) = report.updates.last() {
        lines.push(format!(
            "history_prefix   complete only through sequence {} (trailing omissions not ruled out)",
            last.sequence
        ));
    }
    for log in &report.logs {
        lines.push(format!(
            "log              {}  tree_size={}  quorum={}/{}  witnessed_upper_bound={}",
            log.log_id,
            log.witnessed_tree_size,
            log.verified_witness_ids.len(),
            log.required_witnesses,
            log.witnessed_upper_bound_unix_seconds
        ));
    }
    lines.push(format!("updates ({}):", report.updates.len()));
    for u in &report.updates {
        lines.push(format!(
            "  seq={}  {}  writer={}  epoch={}  leaf={}  witnessed_upper_bound={}",
            u.sequence,
            u.update_id,
            u.writer_user_id,
            u.content_key_epoch,
            u.transparency_leaf_index,
            u.witnessed_upper_bound_unix_seconds
        ));
    }
    lines.push(format!("contributors ({}):", report.contributors.len()));
    for c in &report.contributors {
        let fp_short: String = c.writer_key_fingerprint.chars().take(12).collect();
        lines.push(format!(
            "  {} ({fp_short})  spans={}  ops={}",
            c.writer_user_id, c.span_count, c.op_count
        ));
    }
    write_printable_lines(io, lines)
}
