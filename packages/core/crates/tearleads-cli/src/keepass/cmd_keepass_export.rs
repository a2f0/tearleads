//! `tearleads export-keepass` command implementation (`exportKeepass.ts` parity).

use std::collections::BTreeMap;
use std::path::Path;

use tearleads_client::repos::containers::ContainerRecord;
use tearleads_host::keychain::KeychainBackend;
use zeroize::Zeroizing;

use crate::args::GlobalOptions;
use crate::error::CliError;
use crate::io_ctx::{
    CliEnv, CliIo, HttpPortFactory, open_empty_account_store, printable, resolve_credential,
};
use crate::keepass::file_io::{check_keepass_target, read_local_keepass_file, write_keepass_file};
use crate::keepass::passcode_map::{
    BuiltKeepassExport, ExportFolderNode, ExportPasscodeDocument, build_keepass_export_tree,
};
use crate::keepass::{
    KEEPASS_KEY_FILE_MAX_BYTES, KEEPASS_WRITE_KDF, KeepassKdfConfig, KeepassWriteOptions,
    write_keepass_database,
};
use crate::secrets::write::resolve_abs_path;
use crate::store_session::with_store_session;
use crate::sync_transfer::{api_label, plural, refuse_unwritable};
use crate::sync_transfer_doc_read::{ExportedFolder, PulledDocumentSnapshot, read_export_folder};
use crate::trace::Tracer;

/// Common CLI arguments shared by `export-keepass` and `restore-keepass`.
pub(crate) struct KeepassCommandArgs<'a> {
    pub(crate) file: &'a Path,
    pub(crate) folder_name_override: Option<&'a str>,
    pub(crate) key_file_path: Option<&'a Path>,
}

/// `tearleads export-keepass <file.kdbx> [--name <folder>] [--key-file <path>]`.
///
/// Always uses an ephemeral in-memory store so every folder's listing is complete.
///
/// # Errors
/// Returns [`CliError`] if target file exists, parent dir is missing, stdin
/// conflicts with `--key-stdin`, password is empty/mismatched, any passcode is
/// unwritable, or encryption/write fails.
pub(crate) fn run_export_keepass<K: KeychainBackend, F: HttpPortFactory, I: CliIo>(
    env: &mut CliEnv<K, F>,
    global: &GlobalOptions,
    args: &KeepassCommandArgs<'_>,
    tracer: &Tracer,
    io: &mut I,
) -> Result<(), CliError> {
    run_export_keepass_with_kdf(env, global, args, KEEPASS_WRITE_KDF, tracer, io)
}

pub(crate) fn run_export_keepass_with_kdf<K: KeychainBackend, F: HttpPortFactory, I: CliIo>(
    env: &mut CliEnv<K, F>,
    global: &GlobalOptions,
    args: &KeepassCommandArgs<'_>,
    kdf: KeepassKdfConfig,
    tracer: &Tracer,
    io: &mut I,
) -> Result<(), CliError> {
    let abs_file = resolve_abs_path(args.file)?;
    // Check before signing in, so an existing file costs no session.
    check_keepass_target(&abs_file)?;
    let key_file_bytes = match args.key_file_path {
        Some(kf) => Some(Zeroizing::new(read_local_keepass_file(
            kf,
            "key file",
            KEEPASS_KEY_FILE_MAX_BYTES,
        )?)),
        None => None,
    };
    if global.key_stdin && !io.stdin_is_terminal() {
        return Err(CliError::Runtime(
            "export-keepass --key-stdin reads the recovery key and then the new master password, so it needs a terminal: piped stdin carries only one of them."
                .to_owned(),
        ));
    }
    let cred = resolve_credential(env, global, io)?;
    // Ask before signing in, so a mistyped confirmation costs no session.
    let password = read_new_master_password(io, key_file_bytes.is_some())?;

    let default_name = abs_file
        .file_stem()
        .and_then(|s| s.to_str())
        .unwrap_or_default();
    let selector = args.folder_name_override.unwrap_or(default_name);

    // The store starts empty, so that every folder is listed completely.
    let (folder, built, now_iso) = with_store_session(
        env,
        global,
        &cred,
        open_empty_account_store,
        tracer,
        io,
        |store, client, rng, session| {
            let command = "export-keepass";
            let folder = read_export_folder(store, client, rng, session, command, selector)?;
            let built = build_export_database(&folder.subtree, &folder.documents)?;
            Ok((folder, built, session.now_iso.to_owned()))
        },
    )?;

    refuse_unwritable(io, &built.problems, &abs_file, "passcode")?;

    let kdbx_bytes = tracer.span("encrypt KeePass database", || {
        write_keepass_database(
            &built.root,
            &KeepassWriteOptions {
                name: &folder.name,
                password: (!password.is_empty()).then_some(password.as_str()),
                key_file: key_file_bytes.as_deref().map(Vec::as_slice),
                now_iso: &now_iso,
                kdf,
            },
        )
        .map_err(|err| CliError::Runtime(err.to_string()))
    })?;
    drop(password);
    drop(key_file_bytes);

    tracer.span("write KeePass database", || {
        write_keepass_file(&abs_file, &kdbx_bytes)
    })?;
    report_keepass_export(io, global, &abs_file, &folder, &built)
}

fn read_new_master_password<I: CliIo>(
    io: &mut I,
    has_key_file: bool,
) -> Result<Zeroizing<String>, CliError> {
    let password = io.read_secret("New master password: ")?;
    if password.is_empty() && !has_key_file {
        return Err(CliError::Runtime(
            "Enter a master password for the new database.".to_owned(),
        ));
    }
    if io.stdin_is_terminal() && !password.is_empty() {
        let confirmation = io.read_secret("Confirm master password: ")?;
        if *confirmation != *password {
            return Err(CliError::Runtime(
                "The master passwords do not match.".to_owned(),
            ));
        }
    }
    Ok(password)
}

fn build_export_database(
    subtree: &[ContainerRecord],
    docs_by_folder: &BTreeMap<String, Vec<PulledDocumentSnapshot>>,
) -> Result<BuiltKeepassExport, CliError> {
    let nodes: Vec<ExportFolderNode> = subtree
        .iter()
        .map(|c| ExportFolderNode {
            id: c.id.clone(),
            parent_id: c.parent_id.clone(),
            name: c.display_name.clone().unwrap_or_default(),
        })
        .collect();
    let mapped_docs: BTreeMap<String, Vec<ExportPasscodeDocument>> = docs_by_folder
        .iter()
        .map(|(cid, snaps)| {
            let list = snaps
                .iter()
                .map(|s| ExportPasscodeDocument {
                    document_id: Some(s.document_id.clone()),
                    kind: s.kind.clone(),
                    title: s.title.clone(),
                    fields: s.fields.clone(),
                    rows: s.rows.clone(),
                    attachment_count: s.attachment_count,
                })
                .collect();
            (cid.clone(), list)
        })
        .collect();
    build_keepass_export_tree(&nodes, &mapped_docs)
        .ok_or_else(|| CliError::Runtime("The export has no folder.".to_owned()))
}

fn report_keepass_export<I: CliIo>(
    io: &mut I,
    global: &GlobalOptions,
    file: &Path,
    folder: &ExportedFolder,
    built: &BuiltKeepassExport,
) -> Result<(), CliError> {
    io.write_stdout_line(&printable(&format!(
        "Exported {} in {} from \"{}\" ({}) on {} to {}.",
        plural(built.counts.passcodes, "passcode", None),
        plural(built.counts.folders, "folder", None),
        folder.name,
        folder.id,
        api_label(global),
        file.display(),
    )))?;
    let mut left_out = Vec::new();
    if built.counts.not_passcodes > 0 {
        let verb = if built.counts.not_passcodes == 1 {
            "is"
        } else {
            "are"
        };
        left_out.push(format!(
            "{} that {verb} not a passcode",
            plural(built.counts.not_passcodes, "document", None)
        ));
    }
    if built.counts.attachments > 0 {
        left_out.push(format!(
            "{} (not exported yet)",
            plural(built.counts.attachments, "attachment", None)
        ));
    }
    if !left_out.is_empty() {
        io.write_stdout_line(&format!("Left out: {}.", left_out.join(", ")))?;
    }
    Ok(())
}
