//! `tearleads restore-keepass` command implementation (`restoreKeepass.ts` parity).

use std::collections::BTreeSet;
use std::path::Path;

use tearleads_client::ports::ClockPort;
use tearleads_host::account_store::NativeAccountStore;
use tearleads_host::keychain::KeychainBackend;
use zeroize::Zeroizing;

use crate::args::GlobalOptions;
use crate::cmd_keepass_export::KeepassCommandArgs;
use crate::error::CliError;
use crate::io_ctx::{
    CliEnv, CliIo, HttpPortFactory, open_sync_account_store, printable, resolve_api_origin,
    resolve_credential, with_authenticated_session,
};
use crate::keepass::file_io::read_local_keepass_file;
use crate::keepass::passcode_map::passcode_from_entry;
use crate::keepass::{
    KEEPASS_KEY_FILE_MAX_BYTES, KEEPASS_MAX_FILE_BYTES, KeepassCredentials, KeepassDatabase,
    KeepassGroup, read_keepass_database,
};
use crate::sync_transfer::{
    ResolvePersonalAccountParams, api_label, partial_restore_error, plural,
    resolve_personal_account, unique_folder_name,
};
use crate::sync_transfer_doc_create::{RestoreDocumentsParams, create_restored_documents};
use crate::sync_transfer_folders::{RestoreFolderTree, create_restore_folders};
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
            upload_keepass_database(
                &mut store,
                client,
                rng,
                &KeepassRestoreUpload {
                    auth,
                    derived: &cred.derived,
                    requested_org_id: global.org.as_deref(),
                    file: args.file,
                    folder_name_override: args.folder_name_override,
                    database: &database,
                    now_iso: &now_iso,
                    tracer,
                },
            )
        },
    );
    store.close_now();
    let (folder_id, folder_name, passcodes) = res?;
    report_keepass_restore(io, global, &database, &folder_id, &folder_name, passcodes)
}

struct KeepassRestoreUpload<'a> {
    auth: &'a tearleads_engine::sync::auth::AuthenticatedSession,
    derived: &'a crate::io_ctx::DerivedIdentity,
    requested_org_id: Option<&'a str>,
    file: &'a Path,
    folder_name_override: Option<&'a str>,
    database: &'a KeepassDatabase,
    now_iso: &'a str,
    tracer: &'a Tracer,
}

fn upload_keepass_database<H, K, R>(
    store: &mut NativeAccountStore,
    client: &mut tearleads_engine::sync::http::SyncHttpClient<'_, H, K>,
    rng: &mut R,
    upload: &KeepassRestoreUpload<'_>,
) -> Result<(String, String, usize), CliError>
where
    H: tearleads_client::ports::HttpPort + ?Sized,
    K: ClockPort + ?Sized,
    R: tearleads_client::ports::RngPort + ?Sized,
{
    let mut account = resolve_personal_account(
        store,
        client,
        rng,
        ResolvePersonalAccountParams::new(
            upload.auth,
            upload.derived,
            upload.requested_org_id,
            "restore-keepass",
            upload.now_iso,
        ),
        upload.tracer,
    )?;
    let base_name =
        choose_restore_folder_name(upload.folder_name_override, upload.database, upload.file);
    let siblings: BTreeSet<String> = account
        .containers
        .iter()
        .filter(|c| c.parent_id.as_deref() == Some(account.root_id.as_str()))
        .filter_map(|c| c.display_name.clone())
        .collect();
    let folder_name = unique_folder_name(&base_name, &siblings);

    let restore_res = (|| -> Result<(String, usize), CliError> {
        let folder_tree = RestoreFolderTree {
            root_name: &folder_name,
            root_source: &upload.database.root,
            children_of: |g: &KeepassGroup| g.groups.as_slice(),
            child_name_of: |g: &KeepassGroup| {
                let t = g.name.trim();
                if t.is_empty() {
                    UNNAMED_GROUP.to_owned()
                } else {
                    t.to_owned()
                }
            },
        };
        let groups = create_restore_folders(
            &mut account,
            store,
            client,
            rng,
            &folder_tree,
            upload.now_iso,
            upload.tracer,
        )?;
        let restore_folder_id = groups
            .first()
            .map(|g| g.folder_id.clone())
            .ok_or_else(|| CliError::Runtime("The restore has no folder.".to_owned()))?;
        let docs: Vec<_> = groups
            .iter()
            .flat_map(|entry| {
                entry
                    .source
                    .entries
                    .iter()
                    .map(move |e| passcode_from_entry(&entry.folder_id, e))
            })
            .collect();
        let passcodes = create_restored_documents(
            &account,
            store,
            client,
            rng,
            &RestoreDocumentsParams {
                documents: &docs,
                noun: "passcode",
                restore_folder_id: &restore_folder_id,
                scope: "tearleads.keepass",
                now_iso: upload.now_iso,
            },
            upload.tracer,
        )?;
        Ok((restore_folder_id, passcodes))
    })();
    match restore_res {
        Ok((folder_id, passcodes)) => Ok((folder_id, folder_name, passcodes)),
        Err(err) => Err(partial_restore_error(&err, &folder_name)),
    }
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
    folder_id: &str,
    folder_name: &str,
    passcodes: usize,
) -> Result<(), CliError> {
    let mut counts = GroupCounts::default();
    count_keepass_group(&database.root, &mut counts);
    io.write_stdout_line(&printable(&format!(
        "Restored {} in {} to \"{folder_name}\" ({folder_id}) on {}.",
        plural(passcodes, "passcode", None),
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
