//! Restoring a folder tree with its documents, shared by
//! `restore-matrix-secrets` and `restore-keepass`.

use tearleads_client::ports::{ClockPort, HttpPort, RngPort};
use tearleads_engine::sync::http::SyncHttpClient;
use tearleads_host::account_store::NativeAccountStore;

use crate::error::CliError;
use crate::secrets::documents::RestoreDocumentSpec;
use crate::store_session::StoreSession;
use crate::sync_transfer::resolve_personal_account;
use crate::sync_transfer_doc_create::{RestoreDocumentsParams, create_restored_documents};
use crate::sync_transfer_folders::{RestoreFolderTree, create_restore_folders};

/// A folder tree to restore, and how to read each of its folders.
pub(crate) struct RestoreSource<'a, T> {
    /// The command, named when the account cannot be restored to.
    pub(crate) command_name: &'a str,
    /// Name for the restored folder. It gets a number if a top folder already has it.
    pub(crate) folder_name: &'a str,
    pub(crate) root: &'a T,
    pub(crate) children_of: fn(&T) -> &[T],
    pub(crate) child_name_of: fn(&T) -> String,
    /// The documents of one folder, to be created in the folder with the given id.
    pub(crate) documents_of: fn(&str, &T) -> Vec<RestoreDocumentSpec>,
    /// What one document is called in messages.
    pub(crate) noun: &'a str,
    /// Keeps document ids of different commands apart.
    pub(crate) scope: &'a str,
}

/// `name` without the space around it, or `fallback` if nothing is left.
pub(crate) fn name_or(name: &str, fallback: &str) -> String {
    let name = name.trim();
    if name.is_empty() { fallback } else { name }.to_owned()
}

/// The folder a restore made.
pub(crate) struct RestoredTree {
    pub(crate) folder_id: String,
    pub(crate) folder_name: String,
    pub(crate) documents: usize,
}

/// Creates the folders of `source` under the personal root and then their documents.
///
/// # Errors
/// Returns [`CliError`] if the account has no personal organization, or if creating a
/// folder or document fails; the latter names the folder that is left behind.
pub(crate) fn restore_tree<T, H, K, R>(
    store: &mut NativeAccountStore,
    client: &mut SyncHttpClient<'_, H, K>,
    rng: &mut R,
    session: &StoreSession<'_>,
    source: &RestoreSource<'_, T>,
) -> Result<RestoredTree, CliError>
where
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
    R: RngPort + ?Sized,
{
    let (now_iso, tracer) = (session.now_iso, session.tracer);
    let params = session.account_params(source.command_name);
    let mut account = resolve_personal_account(store, client, rng, params, tracer)?;
    let folder_name = account.unique_top_folder_name(source.folder_name);

    let created = (|| {
        let tree = RestoreFolderTree {
            root_name: &folder_name,
            root_source: source.root,
            children_of: source.children_of,
            child_name_of: source.child_name_of,
        };
        let folders =
            create_restore_folders(&mut account, store, client, rng, &tree, now_iso, tracer)?;
        let folder_id = folders
            .first()
            .map(|folder| folder.folder_id.clone())
            .ok_or_else(|| CliError::Runtime("The restore has no folder.".to_owned()))?;
        let documents: Vec<_> = folders
            .iter()
            .flat_map(|folder| (source.documents_of)(&folder.folder_id, folder.source))
            .collect();
        let params = RestoreDocumentsParams {
            documents: &documents,
            noun: source.noun,
            restore_folder_id: &folder_id,
            scope: source.scope,
            now_iso,
        };
        let count = create_restored_documents(&account, store, client, rng, &params, tracer)?;
        Ok((folder_id, count))
    })();
    let (folder_id, documents) = created.map_err(|err: CliError| {
        CliError::Runtime(format!(
            "{err} Delete the folder \"{folder_name}\" if it was created, then run the command again."
        ))
    })?;
    Ok(RestoredTree {
        folder_id,
        folder_name,
        documents,
    })
}
