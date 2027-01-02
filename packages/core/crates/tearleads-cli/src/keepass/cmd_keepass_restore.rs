//! `tearleads restore-keepass` command implementation (`restoreKeepass.ts` parity).

use std::path::Path;

use tearleads_host::keychain::KeychainBackend;
use zeroize::Zeroizing;

use crate::args::GlobalOptions;
use crate::cmd_keepass_export::KeepassCommandArgs;
use crate::error::CliError;
use crate::io_ctx::{
    CliEnv, CliIo, HttpPortFactory, open_sync_account_store, printable, resolve_credential,
};
use crate::keepass::file_io::read_local_keepass_file;
use crate::keepass::passcode_map::passcode_from_entry;
use crate::keepass::{
    KEEPASS_KEY_FILE_MAX_BYTES, KEEPASS_MAX_FILE_BYTES, KeepassCredentials, KeepassDatabase,
    KeepassGroup, read_keepass_database,
};
use crate::secrets::documents::RestoreDocumentSpec;
use crate::store_session::with_store_session;
use crate::sync_transfer::{api_label, plural};
use crate::sync_transfer_restore::{RestoreSource, RestoredTree, restore_tree};
use crate::trace::Tracer;

const UNNAMED_GROUP: &str = "Untitled group";

/// `tearleads restore-keepass <file.kdbx> [--name <folder>] [--key-file <path>]`.
///
/// # Errors
/// Returns [`CliError`] on stdin conflict, missing/unreadable files, wrong
/// master password/key file, API sync error, or I/O error.
pub(crate) fn run_restore_keepass<K: KeychainBackend, F: HttpPortFactory, I: CliIo>(
    env: &mut CliEnv<K, F>,
    global: &GlobalOptions,
    args: &KeepassCommandArgs<'_>,
    tracer: &Tracer,
    io: &mut I,
) -> Result<(), CliError> {
    if global.key_stdin && !io.stdin_is_terminal() {
        return Err(CliError::Runtime(
            "restore-keepass --key-stdin reads the recovery key and then the master password, so it needs a terminal: piped stdin carries only one of them."
                .to_owned(),
        ));
    }
    let cred = resolve_credential(env, global, io)?;
    let kdbx_bytes =
        read_local_keepass_file(args.file, "KeePass database", KEEPASS_MAX_FILE_BYTES)?;
    let key_file_bytes = match args.key_file_path {
        Some(kf) => Some(Zeroizing::new(read_local_keepass_file(
            kf,
            "key file",
            KEEPASS_KEY_FILE_MAX_BYTES,
        )?)),
        None => None,
    };
    let password = io.read_secret("Master password: ")?;
    // Decrypt before signing in, so a wrong password costs no session.
    let database = tracer.span("decrypt KeePass database", || {
        read_keepass_database(
            &kdbx_bytes,
            &KeepassCredentials {
                password: Some(password.as_str()),
                key_file: key_file_bytes.as_deref().map(Vec::as_slice),
            },
        )
        .map_err(|err| CliError::Runtime(err.to_string()))
    })?;
    drop(password);
    drop(key_file_bytes);

    let folder_name = choose_restore_folder_name(args.folder_name_override, &database, args.file);
    let restored = with_store_session(
        env,
        global,
        &cred,
        open_sync_account_store,
        tracer,
        io,
        |store, client, rng, session| {
            let source = RestoreSource {
                command_name: "restore-keepass",
                folder_name: &folder_name,
                root: &database.root,
                children_of: |group: &KeepassGroup| group.groups.as_slice(),
                child_name_of: keepass_group_name,
                documents_of: keepass_group_documents,
                noun: "passcode",
                scope: "tearleads.keepass",
            };
            restore_tree(store, client, rng, session, &source)
        },
    )?;
    report_keepass_restore(io, global, &database, &restored)
}

fn keepass_group_name(group: &KeepassGroup) -> String {
    let trimmed = group.name.trim();
    if trimmed.is_empty() {
        UNNAMED_GROUP.to_owned()
    } else {
        trimmed.to_owned()
    }
}

fn keepass_group_documents(folder_id: &str, group: &KeepassGroup) -> Vec<RestoreDocumentSpec> {
    group
        .entries
        .iter()
        .map(|entry| passcode_from_entry(folder_id, entry))
        .collect()
}

fn choose_restore_folder_name(
    override_name: Option<&str>,
    database: &KeepassDatabase,
    file: &Path,
) -> String {
    let from_file = file
        .file_stem()
        .and_then(|s| s.to_str())
        .unwrap_or_default();
    [override_name, Some(database.name.as_str()), Some(from_file)]
        .into_iter()
        .flatten()
        .map(str::trim)
        .find(|s| !s.is_empty())
        .unwrap_or("KeePass")
        .to_owned()
}

#[derive(Default)]
struct GroupCounts {
    attachments: usize,
    groups: usize,
    history: usize,
}

fn count_keepass_group(group: &KeepassGroup, counts: &mut GroupCounts) {
    counts.groups += 1;
    for entry in &group.entries {
        counts.attachments += entry.attachments.len();
        counts.history += entry.history_count;
    }
    for child in &group.groups {
        count_keepass_group(child, counts);
    }
}

fn report_keepass_restore<I: CliIo>(
    io: &mut I,
    global: &GlobalOptions,
    database: &KeepassDatabase,
    restored: &RestoredTree,
) -> Result<(), CliError> {
    let RestoredTree {
        folder_id,
        folder_name,
        documents,
    } = restored;
    let mut counts = GroupCounts::default();
    count_keepass_group(&database.root, &mut counts);
    io.write_stdout_line(&printable(&format!(
        "Restored {} in {} to \"{folder_name}\" ({folder_id}) on {}.",
        plural(*documents, "passcode", None),
        plural(counts.groups, "folder", None),
        api_label(global),
    )))?;
    let mut left_out = Vec::new();
    if database.skipped.recycled_entries > 0 {
        left_out.push(format!(
            "{} in the recycle bin",
            plural(database.skipped.recycled_entries, "entry", Some("entries"))
        ));
    }
    if counts.attachments > 0 {
        left_out.push(format!(
            "{} (not imported yet)",
            plural(counts.attachments, "attachment", None)
        ));
    }
    if counts.history > 0 {
        left_out.push(plural(counts.history, "history version", None));
    }
    if !left_out.is_empty() {
        io.write_stdout_line(&format!("Left out: {}.", left_out.join(", ")))?;
    }
    Ok(())
}
