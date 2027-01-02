//! `tearleads restore-matrix-secrets` and `tearleads export-matrix-secrets`
//! command implementations (`restoreMatrixSecrets.ts` and
//! `exportMatrixSecrets.ts` parity).

use std::path::Path;

use tearleads_host::keychain::KeychainBackend;

use crate::args::GlobalOptions;
use crate::error::CliError;
use crate::io_ctx::{
    CliEnv, CliIo, HttpPortFactory, open_empty_account_store, open_sync_account_store, printable,
    resolve_credential,
};
use crate::secrets::documents::{
    RestoreDocumentSpec, SecretFileResult, secret_document_from_file, secret_file_from_document,
};
use crate::secrets::env_file::env_lines_left_out;
use crate::secrets::read::read_matrix_secrets;
use crate::secrets::write::{check_matrix_secrets_target, resolve_abs_path, write_matrix_secrets};
use crate::secrets::{
    MATRIX_SECRETS_MAX_FILE_BYTES, MatrixSecretsFileContent, MatrixSecretsFolder,
    MatrixSecretsOutputFile, MatrixSecretsOutputFolder, MatrixSecretsTree,
};
use crate::store_session::with_store_session;
use crate::sync_transfer::{api_label, plural, refuse_unwritable};
use crate::sync_transfer_doc_read::{
    ExportedFolder, PulledDocumentSnapshot, path_below, read_export_folder,
};
use crate::sync_transfer_restore::{RestoreSource, RestoredTree, name_or, restore_tree};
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
    let folder_name = [folder_name_override, Some(tree.root.name.as_str())]
        .into_iter()
        .flatten()
        .map(str::trim)
        .find(|s| !s.is_empty())
        .unwrap_or(DEFAULT_FOLDER_NAME);
    let restored = with_store_session(
        env,
        global,
        &cred,
        open_sync_account_store,
        tracer,
        io,
        |store, client, rng, session| {
            let source = RestoreSource {
                command_name: "restore-matrix-secrets",
                folder_name,
                root: &tree.root,
                children_of: |folder: &MatrixSecretsFolder| folder.folders.as_slice(),
                child_name_of: |folder| name_or(&folder.name, UNNAMED_FOLDER),
                documents_of: matrix_folder_documents,
                noun: "file",
                scope: "tearleads.matrix-secrets",
            };
            restore_tree(store, client, rng, session, &source)
        },
    )?;
    report_restore(io, global, &tree, &restored)
}

fn matrix_folder_documents(
    folder_id: &str,
    folder: &MatrixSecretsFolder,
) -> Vec<RestoreDocumentSpec> {
    folder
        .files
        .iter()
        .map(|file| secret_document_from_file(folder_id, file))
        .collect()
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
    restored: &RestoredTree,
) -> Result<(), CliError> {
    let RestoredTree {
        folder_id,
        folder_name,
        ..
    } = restored;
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
    let selector = folder_name_override.unwrap_or(&target.name);
    // The store starts empty, so that every folder is listed completely.
    let (folder, exported) = with_store_session(
        env,
        global,
        &cred,
        open_empty_account_store,
        tracer,
        io,
        |store, client, rng, session| {
            let command = "export-matrix-secrets";
            let folder = read_export_folder(store, client, rng, session, command, selector)?;
            let built = build_exported_tree(&folder)?;
            Ok((folder, built))
        },
    )?;

    refuse_unwritable(io, &exported.problems, &abs_dir, "document")?;
    tracer.span("write matrix-secrets", || {
        write_matrix_secrets(&abs_dir, &exported.root)
    })?;
    report_export(io, global, &abs_dir, &folder, &exported)
}

#[derive(Default)]
struct ExportCounts {
    env_files: usize,
    folders: usize,
    not_files: usize,
    passcodes: usize,
}

struct ExportedMatrixTree {
    root: MatrixSecretsOutputFolder,
    counts: ExportCounts,
    problems: Vec<String>,
}

fn build_exported_tree(folder: &ExportedFolder) -> Result<ExportedMatrixTree, CliError> {
    let mut counts = ExportCounts::default();
    let mut problems = Vec::new();
    let root = folder.convert(
        |node, path, documents| {
            counts.folders += 1;
            MatrixSecretsOutputFolder {
                name: node.display_name.clone().unwrap_or_default(),
                files: output_files(documents, path, &mut counts, &mut problems),
                folders: Vec::new(),
            }
        },
        |output| &mut output.folders,
    )?;
    Ok(ExportedMatrixTree {
        root,
        counts,
        problems,
    })
}

/// The files that the documents of the folder at `path` are written to.
fn output_files(
    documents: &[PulledDocumentSnapshot],
    path: &str,
    counts: &mut ExportCounts,
    problems: &mut Vec<String>,
) -> Vec<MatrixSecretsOutputFile> {
    let mut files = Vec::new();
    for document in documents {
        match secret_file_from_document(document) {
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
                let name = if name.is_empty() { "(no name)" } else { &name };
                problems.push(format!("{}: {problem}.", path_below(path, name)));
            }
        }
    }
    files
}

fn report_export<I: CliIo>(
    io: &mut I,
    global: &GlobalOptions,
    directory: &Path,
    folder: &ExportedFolder,
    exported: &ExportedMatrixTree,
) -> Result<(), CliError> {
    io.write_stdout_line(&printable(&format!(
        "Exported {} and {} in {} from \"{}\" ({}) on {} to {}.",
        plural(exported.counts.env_files, ".env file", None),
        plural(exported.counts.passcodes, "other file", None),
        plural(exported.counts.folders, "folder", None),
        folder.name,
        folder.id,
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
