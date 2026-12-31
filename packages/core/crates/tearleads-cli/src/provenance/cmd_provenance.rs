//! `tearleads provenance export` and offline `tearleads provenance verify`
//! commands for strict-witnessed `.tlproof` v1 bundles (`#4643` Phase 5).

use std::fs::{self, OpenOptions};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};

use serde_json::Value;
use tearleads_client::ports::RngPort;
use tearleads_engine::blobs::PureRustBulkCrypto;
use tearleads_engine::crdt::derive_peer_id;
use tearleads_engine::provenance::{
    ExportDocumentProvenanceParams, VerifiedProvenanceBundleReport,
    verify_provenance_bundle_offline, verify_provenance_report_to_json,
};
use tearleads_host::keychain::KeychainBackend;

use super::cmd_history::ensure_history_doc_target;
use crate::args::{GlobalOptions, ProvenanceCommand};
use crate::error::CliError;
use crate::io_ctx::{
    CliEnv, CliIo, HttpPortFactory, open_sync_account_store, printable, resolve_api_origin,
    resolve_credential, with_authenticated_session,
};
use crate::online_sync_keys::CliSyncSession;
use crate::online_sync_orgs::{
    fetch_organization_memberships, select_target_organizations,
    sync_principal_and_unwrap_with_refusals,
};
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

use tearleads_core::provenance::MAX_PROVENANCE_BUNDLE_BYTES;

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

fn create_new_0600_file(path: &Path, contents: &str) -> std::io::Result<()> {
    let mut opts = OpenOptions::new();
    opts.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        opts.mode(0o600);
    }
    let mut file = opts.open(path)?;
    let write_res = file
        .write_all(contents.as_bytes())
        .and_then(|()| file.sync_all());
    drop(file);
    if let Err(err) = write_res {
        let _ = fs::remove_file(path);
        return Err(err);
    }
    Ok(())
}

pub(crate) fn write_bundle_file(path: &Path, contents: &str, force: bool) -> Result<(), CliError> {
    if !force && path.exists() {
        return Err(CliError::Runtime(format!(
            "refusing to overwrite existing file '{}' (pass --force to overwrite)",
            path.display()
        )));
    }
    let mut created: Option<(PathBuf, fs::File)> = None;
    for attempt in 0..16_u64 {
        let candidate = sibling_temp_path(path, attempt);
        let mut opts = OpenOptions::new();
        opts.write(true).create_new(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            opts.mode(0o600);
        }
        match opts.open(&candidate) {
            Ok(file) => {
                created = Some((candidate, file));
                break;
            }
            Err(err) if err.kind() == std::io::ErrorKind::AlreadyExists => {}
            Err(err) => {
                return Err(CliError::Runtime(format!(
                    "failed to write provenance bundle '{}': {err}",
                    path.display()
                )));
            }
        }
    }
    let (tmp_path, mut file) = created.ok_or_else(|| {
        CliError::Runtime(format!(
            "failed to allocate temporary file for provenance bundle '{}'",
            path.display()
        ))
    })?;
    let write_res = file
        .write_all(contents.as_bytes())
        .and_then(|()| file.sync_all());
    drop(file);
    if let Err(err) = write_res {
        let _ = fs::remove_file(&tmp_path);
        return Err(CliError::Runtime(format!(
            "failed to write provenance bundle '{}': {err}",
            path.display()
        )));
    }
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
                create_new_0600_file(path, contents)
            }
            other => other,
        }
    };
    if let Err(err) = publish_res {
        let _ = fs::remove_file(&tmp_path);
        if err.kind() == std::io::ErrorKind::AlreadyExists {
            return Err(CliError::Runtime(format!(
                "refusing to overwrite existing file '{}' (pass --force to overwrite)",
                path.display()
            )));
        }
        return Err(CliError::Runtime(format!(
            "failed to write provenance bundle '{}': {err}",
            path.display()
        )));
    }
    Ok(())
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
        return Err(CliError::Runtime(format!(
            "refusing to overwrite existing file '{}' (pass --force to overwrite)",
            output_path.display()
        )));
    }
    let trust_manifest_json = trust_manifest_path
        .map(|p| read_bounded_utf8_file(p, "trust manifest", MAX_TRUST_MANIFEST_BYTES))
        .transpose()?;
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
            let (_local_id, document_id) = ensure_history_doc_target(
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
            let exported = tracer.span("export provenance bundle", || {
                session.executor.export_document_provenance(
                    store.db_mut(),
                    client,
                    &crypto,
                    rng,
                    &mut session.held_citations,
                    ExportDocumentProvenanceParams {
                        document_id: &document_id,
                        trust_manifest_json: trust_manifest_json.as_deref(),
                        now_iso: &now_iso,
                    },
                )
            })?;
            Ok((document_id, exported))
        },
    );
    store.close_now();
    let (document_id, exported) = res?;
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
        let encoded = serde_json::to_string_pretty(&out)
            .map_err(|e| CliError::Runtime(format!("failed to serialize export summary: {e}")))?;
        io.write_stdout_line(&encoded)?;
    } else {
        io.write_stdout_line(&printable(&format!(
            "exported      {} ({} bytes)",
            output_path.display(),
            bundle_json.len()
        )))?;
        io.write_stdout_line(&printable(&format!("document_id   {document_id}")))?;
    }
    Ok(())
}

fn emit_verified_report<I: CliIo>(
    report: &VerifiedProvenanceBundleReport,
    json_out: bool,
    io: &mut I,
) -> Result<(), CliError> {
    if json_out {
        let val = verify_provenance_report_to_json(report);
        let encoded = serde_json::to_string_pretty(&val).map_err(|e| {
            CliError::Runtime(format!("failed to serialize provenance report: {e}"))
        })?;
        io.write_stdout_line(&encoded)?;
        return Ok(());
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
    for line in lines {
        io.write_stdout_line(&printable(&line))?;
    }
    Ok(())
}
