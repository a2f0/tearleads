//! `tearleads restore-matrix-secrets` and `tearleads export-matrix-secrets`
//! command implementations (`restoreMatrixSecrets.ts` and
//! `exportMatrixSecrets.ts` parity).

use std::collections::{BTreeMap, BTreeSet};
use std::path::Path;

use tearleads_client::ports::ClockPort;
use tearleads_client::repos::containers::ContainerRecord;
use tearleads_host::account_store::NativeAccountStore;
use tearleads_host::keychain::KeychainBackend;

use crate::args::GlobalOptions;
use crate::error::CliError;
use crate::io_ctx::{
    CliEnv, CliIo, HttpPortFactory, open_sync_account_store, printable, resolve_api_origin,
    resolve_credential, with_authenticated_session,
};
use crate::secrets::documents::{
    ExportSecretDocument, SecretFileResult, secret_document_from_file, secret_file_from_document,
};
use crate::secrets::env_file::env_lines_left_out;
use crate::secrets::read::read_matrix_secrets;
use crate::secrets::write::{check_matrix_secrets_target, resolve_abs_path, write_matrix_secrets};
use crate::secrets::{
    MATRIX_SECRETS_MAX_FILE_BYTES, MatrixSecretsFileContent, MatrixSecretsFolder,
    MatrixSecretsOutputFile, MatrixSecretsOutputFolder, MatrixSecretsTree,
};
use crate::sync_transfer::{
    ResolvePersonalAccountParams, api_label, collect_export_subtree, partial_restore_error, plural,
    resolve_personal_account, select_export_folder, unique_folder_name,
};
use crate::sync_transfer_doc_create::{RestoreDocumentsParams, create_restored_documents};
use crate::sync_transfer_doc_read::{PulledDocumentSnapshot, read_subtree_documents};
use crate::sync_transfer_folders::{RestoreFolderTree, create_restore_folders};
use crate::trace::Tracer;

const DEFAULT_FOLDER_NAME: &str = "matrix-secrets";
const UNNAMED_FOLDER: &str = "Untitled folder";

/// `tearleads restore-matrix-secrets <dir> [--name <folder>]`.
///
/// # Errors
/// Returns [`CliError`] on invalid directory, credential failure, sync/API error, or I/O error.
pub(crate) fn run_restore_matrix_secrets<K: KeychainBackend, F: HttpPortFactory, I: CliIo>(
    env: &mut CliEnv<K, F>,
    global: &GlobalOptions,
    directory: &Path,
    folder_name_override: Option<&str>,
    tracer: &Tracer,
    io: &mut I,
) -> Result<(), CliError> {
    let cred = resolve_credential(env, global, io)?;
    // Read before signing in, so a wrong path costs no session.
    let tree = tracer.span("read matrix-secrets", || read_matrix_secrets(directory))?;
    let api_origin = resolve_api_origin(env, global).to_owned();
    let expected_uid = cred.saved.as_ref().map(|s| s.user_id.clone());
    let now_iso = env.clock.now_iso();
    let mut store = open_sync_account_store(env, global, &cred)?;

    let result = with_authenticated_session(
        env,
        &api_origin,
        &cred.derived,
        expected_uid.as_deref(),
        tracer,
        io,
        |client, auth, rng| {
            let mut account = resolve_personal_account(
                &mut store,
                client,
                rng,
                ResolvePersonalAccountParams::new(
                    auth,
                    &cred.derived,
                    global.org.as_deref(),
                    "restore-matrix-secrets",
                    &now_iso,
                ),
                tracer,
            )?;
            let base_name = [folder_name_override, Some(tree.root.name.as_str())]
                .into_iter()
                .flatten()
                .map(str::trim)
                .find(|s| !s.is_empty())
                .unwrap_or(DEFAULT_FOLDER_NAME);
            let siblings: BTreeSet<String> = account
                .containers
                .iter()
                .filter(|c| c.parent_id.as_deref() == Some(account.root_id.as_str()))
                .filter_map(|c| c.display_name.clone())
                .collect();
            let folder_name = unique_folder_name(base_name, &siblings);

            let restore_res = (|| -> Result<String, CliError> {
                let folders = create_restore_folders(
                    &mut account,
                    &mut store,
                    client,
                    rng,
                    &RestoreFolderTree {
                        root_name: &folder_name,
                        root_source: &tree.root,
                        children_of: |f: &MatrixSecretsFolder| f.folders.as_slice(),
                        child_name_of: matrix_folder_name,
                    },
                    &now_iso,
                    tracer,
                )?;
                let restore_folder_id = folders
                    .first()
                    .map(|f| f.folder_id.clone())
                    .ok_or_else(|| CliError::Runtime("The restore has no folder.".to_owned()))?;
                let docs: Vec<_> = folders
                    .iter()
                    .flat_map(|entry| {
                        entry
                            .source
                            .files
                            .iter()
                            .map(move |file| secret_document_from_file(&entry.folder_id, file))
                    })
                    .collect();
                let _ = create_restored_documents(
                    &account,
                    &mut store,
                    client,
                    rng,
                    &RestoreDocumentsParams {
                        documents: &docs,
                        noun: "file",
                        restore_folder_id: &restore_folder_id,
                        scope: "tearleads.matrix-secrets",
                        now_iso: &now_iso,
                    },
                    tracer,
                )?;
                Ok(restore_folder_id)
            })();
            match restore_res {
                Ok(folder_id) => Ok((folder_id, folder_name)),
                Err(err) => Err(partial_restore_error(&err, &folder_name)),
            }
        },
    );
    store.close_now();
    let (folder_id, folder_name) = result?;
    report_restore(io, global, &tree, &folder_id, &folder_name)
}

fn matrix_folder_name(folder: &MatrixSecretsFolder) -> String {
    let trimmed = folder.name.trim();
    if trimmed.is_empty() {
        UNNAMED_FOLDER.to_owned()
    } else {
        trimmed.to_owned()
    }
}

#[derive(Default)]
struct RestoreCounts {
    comment_lines: usize,
    env_files: usize,
    folders: usize,
    other_lines: usize,
    passcodes: usize,
}

fn count_tree(folder: &MatrixSecretsFolder, counts: &mut RestoreCounts) {
    counts.folders += 1;
    for file in &folder.files {
        match &file.content {
            MatrixSecretsFileContent::Env(text) => {
                let left = env_lines_left_out(text);
                counts.env_files += 1;
                counts.comment_lines += left.comments;
                counts.other_lines += left.other;
            }
            MatrixSecretsFileContent::Text(_) | MatrixSecretsFileContent::Binary(_) => {
                counts.passcodes += 1;
            }
        }
    }
    for sub in &folder.folders {
        count_tree(sub, counts);
    }
}

fn report_restore<I: CliIo>(
    io: &mut I,
    global: &GlobalOptions,
    tree: &MatrixSecretsTree,
    folder_id: &str,
    folder_name: &str,
) -> Result<(), CliError> {
    let mut counts = RestoreCounts::default();
    count_tree(&tree.root, &mut counts);
    io.write_stdout_line(&printable(&format!(
        "Restored {} and {} in {} to \"{folder_name}\" ({folder_id}) on {}.",
        plural(counts.env_files, ".env file", None),
        plural(counts.passcodes, "passcode", None),
        plural(counts.folders, "folder", None),
        api_label(global),
    )))?;

    let mut left_out = Vec::new();
    if counts.comment_lines > 0 {
        left_out.push(format!(
            "{} in .env files",
            plural(counts.comment_lines, "comment line", None)
        ));
    }
    if counts.other_lines > 0 {
        left_out.push(format!(
            "{} in .env files that are not NAME=value",
            plural(counts.other_lines, "line", None)
        ));
    }
    if tree.skipped.hidden > 0 {
        left_out.push(plural(
            tree.skipped.hidden,
            "hidden entry",
            Some("hidden entries"),
        ));
    }
    if tree.skipped.links > 0 {
        left_out.push(format!(
            "{} (not followed)",
            plural(tree.skipped.links, "symbolic link", None)
        ));
    }
    if tree.skipped.special > 0 {
        left_out.push(plural(
            tree.skipped.special,
            "socket, pipe, or device",
            Some("sockets, pipes, or devices"),
        ));
    }
    if tree.skipped.too_large > 0 {
        left_out.push(format!(
            "{} over {} MiB",
            plural(tree.skipped.too_large, "file", None),
            MATRIX_SECRETS_MAX_FILE_BYTES / 1024 / 1024
        ));
    }
    if !left_out.is_empty() {
        io.write_stdout_line(&format!("Left out: {}.", left_out.join(", ")))?;
    }
    Ok(())
}

/// `tearleads export-matrix-secrets <dir> [--name <folder>]`.
///
/// Always uses an ephemeral in-memory store so every folder's listing is complete.
///
/// # Errors
/// Returns [`CliError`] if the target directory is invalid/non-empty, the folder
/// cannot be selected, any document is unwritable, or writing fails.
pub(crate) fn run_export_matrix_secrets<K: KeychainBackend, F: HttpPortFactory, I: CliIo>(
    env: &mut CliEnv<K, F>,
    global: &GlobalOptions,
    directory: &Path,
    folder_name_override: Option<&str>,
    tracer: &Tracer,
    io: &mut I,
) -> Result<(), CliError> {
    let abs_dir = resolve_abs_path(directory)?;
    // Check before signing in, so a non-empty folder costs no session.
    let target = check_matrix_secrets_target(&abs_dir)?;
    let cred = resolve_credential(env, global, io)?;
    let api_origin = resolve_api_origin(env, global).to_owned();
    let expected_uid = cred.saved.as_ref().map(|s| s.user_id.clone());
    let now_iso = env.clock.now_iso();
    let now_ms = i64::try_from(env.clock.now_ms()).unwrap_or(i64::MAX);
    // Force ephemeral store matching TS CLI so every folder listing is complete.
    let mut store = NativeAccountStore::open_ephemeral(
        global.target,
        &cred.derived.signing_fingerprint,
        now_ms,
    )?;

    let label = api_label(global);
    let selector = folder_name_override.unwrap_or(&target.name).to_owned();
    let res = with_authenticated_session(
        env,
        &api_origin,
        &cred.derived,
        expected_uid.as_deref(),
        tracer,
        io,
        |client, auth, rng| {
            let mut account = resolve_personal_account(
                &mut store,
                client,
                rng,
                ResolvePersonalAccountParams::new(
                    auth,
                    &cred.derived,
                    global.org.as_deref(),
                    "export-matrix-secrets",
                    &now_iso,
                ),
                tracer,
            )?;
            let top = select_export_folder(
                &account.containers,
                &account.root_id,
                &account.metadata_ready_ids,
                &selector,
                &label,
            )?;
            let subtree =
                collect_export_subtree(&account.containers, top, &account.metadata_ready_ids)?;
            let subtree_owned: Vec<ContainerRecord> = subtree.into_iter().cloned().collect();
            let subtree_refs: Vec<&ContainerRecord> = subtree_owned.iter().collect();
            let docs = read_subtree_documents(
                &mut account,
                &mut store,
                client,
                rng,
                &subtree_refs,
                &now_iso,
                tracer,
            )?;
            build_exported_tree(&subtree_owned, &docs)
        },
    );
    store.close_now();
    let exported = res?;

    if !exported.problems.is_empty() {
        for problem in &exported.problems {
            io.write_stderr_line(&printable(&format!("Cannot write {problem}")))?;
        }
        return Err(CliError::Runtime(format!(
            "Nothing was written to {}: fix {} in the app, then run the export again.",
            abs_dir.display(),
            plural(exported.problems.len(), "document", None)
        )));
    }
    tracer.span("write matrix-secrets", || {
        write_matrix_secrets(&abs_dir, &exported.root)
    })?;
    report_export(io, global, &abs_dir, &exported)
}

#[derive(Default)]
struct ExportCounts {
    env_files: usize,
    folders: usize,
    not_files: usize,
    passcodes: usize,
}

struct ExportedMatrixTree {
    folder_id: String,
    folder_name: String,
    root: MatrixSecretsOutputFolder,
    counts: ExportCounts,
    problems: Vec<String>,
}

fn build_exported_tree(
    subtree: &[ContainerRecord],
    docs_by_folder: &BTreeMap<String, Vec<PulledDocumentSnapshot>>,
) -> Result<ExportedMatrixTree, CliError> {
    let top = subtree
        .first()
        .ok_or_else(|| CliError::Runtime("The export has no folder.".to_owned()))?;
    let mut counts = ExportCounts::default();
    let mut problems = Vec::new();
    let root = build_output_folder(top, "", subtree, docs_by_folder, &mut counts, &mut problems);
    Ok(ExportedMatrixTree {
        folder_id: top.id.clone(),
        folder_name: top.display_name.clone().unwrap_or_default(),
        root,
        counts,
        problems,
    })
}

fn build_output_folder(
    node: &ContainerRecord,
    rel_path: &str,
    subtree: &[ContainerRecord],
    docs_by_folder: &BTreeMap<String, Vec<PulledDocumentSnapshot>>,
    counts: &mut ExportCounts,
    problems: &mut Vec<String>,
) -> MatrixSecretsOutputFolder {
    counts.folders += 1;
    let mut files: Vec<MatrixSecretsOutputFile> = Vec::new();
    if let Some(snaps) = docs_by_folder.get(&node.id) {
        for snap in snaps {
            let doc = ExportSecretDocument {
                kind: snap.kind.clone(),
                fields: snap.fields.clone(),
                rows: snap.rows.clone(),
            };
            match secret_file_from_document(&doc) {
                SecretFileResult::EnvFile(file) => {
                    counts.env_files += 1;
                    files.push(file);
                }
                SecretFileResult::Passcode(file) => {
                    counts.passcodes += 1;
                    files.push(file);
                }
                SecretFileResult::NotAFile => counts.not_files += 1,
                SecretFileResult::Unwritable { name, problem } => {
                    let display = if name.is_empty() { "(no name)" } else { &name };
                    let at = if rel_path.is_empty() {
                        display.to_owned()
                    } else {
                        format!("{rel_path}/{display}")
                    };
                    problems.push(format!("{at}: {problem}."));
                }
            }
        }
    }
    let folders = subtree
        .iter()
        .filter(|child| child.parent_id.as_deref() == Some(node.id.as_str()))
        .map(|child| {
            let cname = child.display_name.as_deref().unwrap_or("");
            let next = if rel_path.is_empty() {
                cname.to_owned()
            } else {
                format!("{rel_path}/{cname}")
            };
            build_output_folder(child, &next, subtree, docs_by_folder, counts, problems)
        })
        .collect();
    MatrixSecretsOutputFolder {
        name: node.display_name.clone().unwrap_or_default(),
        files,
        folders,
    }
}

fn report_export<I: CliIo>(
    io: &mut I,
    global: &GlobalOptions,
    directory: &Path,
    exported: &ExportedMatrixTree,
) -> Result<(), CliError> {
    io.write_stdout_line(&printable(&format!(
        "Exported {} and {} in {} from \"{}\" ({}) on {} to {}.",
        plural(exported.counts.env_files, ".env file", None),
        plural(exported.counts.passcodes, "other file", None),
        plural(exported.counts.folders, "folder", None),
        exported.folder_name,
        exported.folder_id,
        api_label(global),
        directory.display(),
    )))?;
    if exported.counts.not_files > 0 {
        let (noun, verb) = if exported.counts.not_files == 1 {
            ("document", "is")
        } else {
            ("documents", "are")
        };
        io.write_stdout_line(&format!(
            "Left out {} {noun} that {verb} not a .env file or a passcode with Contents.",
            exported.counts.not_files
        ))?;
    }
    Ok(())
}
