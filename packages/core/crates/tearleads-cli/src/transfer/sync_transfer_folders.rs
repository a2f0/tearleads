//! Parent-first online folder creation (`POST /containers/with-metadata-document`)
//! and display-name metadata document push shared by `restore-matrix-secrets`
//! and `restore-keepass`.

use cipher::KeyInit as _;
use hmac::{Hmac, Mac};
use serde_json::Value;
use sha2::Sha256;
use tearleads_client::ports::{ClockPort, HttpPort, RngPort, StoragePort};
use tearleads_client::repos::containers::{get_container, upsert_container};
use tearleads_engine::blobs::PureRustBulkCrypto;
use tearleads_engine::seed::deterministic::derive_stable_document_id;
use tearleads_engine::seed::{ContainerDisplayTarget, push_created_container_display};
use tearleads_engine::sync::document_push::DocumentPushOutcome;
use tearleads_engine::sync::hex_lower;
use tearleads_engine::sync::http::SyncHttpClient;
use tearleads_engine::sync::mutations::create_container;
use tearleads_host::account_store::NativeAccountStore;
use zeroize::Zeroizing;

use crate::error::CliError;
use crate::sync_transfer::PersonalAccountContext;
use crate::trace::Tracer;

type HmacSha256 = Hmac<Sha256>;

/// Derives the deterministic v4-shaped UUID compatible with
/// `deriveStableDocumentId` in `@tearleads/client-sdk`.
pub(crate) fn derive_restore_document_id(
    signing_secret_key: &[u8],
    scope: &str,
    restore_folder_id: &str,
    ordinal: usize,
    source_id: &str,
) -> Result<String, CliError> {
    let mut mac = HmacSha256::new_from_slice(signing_secret_key)
        .map_err(|e| CliError::Runtime(format!("HMAC init failed: {e}")))?;
    let input = format!("{scope}/{restore_folder_id}/{ordinal}/{source_id}");
    mac.update(input.as_bytes());
    let local_id = hex_lower(&mac.finalize().into_bytes());
    Ok(derive_stable_document_id(&local_id))
}

/// Created folder mapped back to its source tree node.
#[derive(Debug, Clone)]
pub(crate) struct CreatedFolderEntry<T> {
    /// Committed server container ID.
    pub(crate) folder_id: String,
    /// Source node metadata.
    pub(crate) source: T,
}

/// Source folder hierarchy and traversal callbacks for [`create_restore_folders`].
pub(crate) struct RestoreFolderTree<'a, T> {
    pub(crate) root_name: &'a str,
    pub(crate) root_source: &'a T,
    pub(crate) children_of: fn(&T) -> &[T],
    pub(crate) child_name_of: fn(&T) -> String,
}

/// Creates a parent-first hierarchy of child folders on the API (with each
/// folder's display name pushed to its metadata document).
pub(crate) fn create_restore_folders<'a, T, H, K, R>(
    account: &mut PersonalAccountContext,
    store: &mut NativeAccountStore,
    client: &mut SyncHttpClient<'_, H, K>,
    rng: &mut R,
    tree: &RestoreFolderTree<'a, T>,
    now_iso: &str,
    tracer: &Tracer,
) -> Result<Vec<CreatedFolderEntry<&'a T>>, CliError>
where
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
    R: RngPort + ?Sized,
{
    let root_projection = account
        .container_projections
        .get(&account.root_id)
        .cloned()
        .ok_or_else(|| {
            CliError::Runtime("Missing verified writer projection for root container.".to_owned())
        })?;
    let mut known_keks = account.sync.executor.known_container_keks().clone();
    let mut created = Vec::new();
    tracer.span("create folders", || {
        create_folder_recursive(
            &mut CreateFolderEnv {
                account,
                store,
                client,
                rng,
                known_keks: &mut known_keks,
                now_iso,
            },
            root_projection,
            tree.root_name,
            tree.root_source,
            tree.children_of,
            tree.child_name_of,
            &mut created,
        )
    })?;
    for (ep_id, kek) in known_keks {
        let _ = account
            .sync
            .executor
            .known_container_keks_mut()
            .insert(ep_id, kek);
    }
    Ok(created)
}

struct CreateFolderEnv<'a, 'c, H: HttpPort + ?Sized, K: ClockPort + ?Sized, R: RngPort + ?Sized> {
    account: &'a mut PersonalAccountContext,
    store: &'a mut NativeAccountStore,
    client: &'a mut SyncHttpClient<'c, H, K>,
    rng: &'a mut R,
    known_keks: &'a mut tearleads_core::canonical::StringMap<Zeroizing<[u8; 32]>>,
    now_iso: &'a str,
}

fn create_folder_recursive<'a, T, H, K, R>(
    env: &mut CreateFolderEnv<'_, '_, H, K, R>,
    parent_projection: Value,
    folder_name: &str,
    source: &'a T,
    children_of: fn(&T) -> &[T],
    child_name_of: fn(&T) -> String,
    out: &mut Vec<CreatedFolderEntry<&'a T>>,
) -> Result<(), CliError>
where
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
    R: RngPort + ?Sized,
{
    let crypto = PureRustBulkCrypto;
    let (created, named) = {
        let trust_scope = env
            .account
            .sync
            .executor
            .trust_scope_for_org(Some(&env.account.author.organization_id));
        let mutation_ctx = crate::online_sync_keys::mutation_context_for_scope(
            &env.account.sync.executor,
            &trust_scope,
            env.now_iso,
        );
        let mut lane = tearleads_engine::sync::mutations::SyncLanePorts::new(
            env.store.db_mut(),
            env.client,
            &crypto,
            env.rng,
            &mut env.account.sync.held_citations,
        );
        let created = create_container(
            &mut lane,
            parent_projection,
            &tearleads_engine::sync::mutations::CreateContainerSpec::default(),
            &mutation_ctx,
            env.known_keks,
        )?;
        let named = push_created_container_display(
            &mut lane,
            &created,
            ContainerDisplayTarget {
                display_name: folder_name,
                icon: None,
            },
            &env.account.author,
            env.now_iso,
        )?;
        (created, named)
    };
    save_committed_name(
        env.store.db_mut(),
        &created.ack.container.head.container_id,
        folder_name,
        &named,
        env.now_iso,
    )?;

    let child_id = created.ack.container.head.container_id.clone();
    let _ = env
        .known_keks
        .insert(created.container_key_epoch_id, created.container_kek);
    let child_proj = created.writer_projection;
    let _ = env
        .account
        .container_projections
        .insert(child_id.clone(), child_proj.clone());
    out.push(CreatedFolderEntry {
        folder_id: child_id,
        source,
    });

    for child in children_of(source) {
        let name = child_name_of(child);
        create_folder_recursive(
            env,
            child_proj.clone(),
            &name,
            child,
            children_of,
            child_name_of,
            out,
        )?;
    }
    Ok(())
}

/// Shows `folder_name` on the local folder once the server has taken it.
fn save_committed_name<S: StoragePort + ?Sized>(
    storage: &mut S,
    container_id: &str,
    folder_name: &str,
    outcome: &DocumentPushOutcome,
    now_iso: &str,
) -> Result<(), CliError> {
    match outcome {
        DocumentPushOutcome::Synced { settled_count, .. } if *settled_count >= 1 => {
            if let Some(mut ctr) = get_container(storage, container_id)? {
                ctr.display_name = Some(folder_name.to_owned());
                now_iso.clone_into(&mut ctr.local_updated_at);
                upsert_container(storage, &ctr)?;
            }
            Ok(())
        }
        other => Err(CliError::Runtime(format!(
            "failed to commit folder name metadata for {container_id}: {other:?}"
        ))),
    }
}
