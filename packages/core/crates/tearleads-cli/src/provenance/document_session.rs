//! Signed-in session for one synced document, shared by `history verify` and
//! `provenance export`.

use tearleads_client::ports::{ClockPort, HttpPort, RngPort, StoragePort};
use tearleads_client::repos::documents::{
    DocumentRecord, find_document_by_server_id, get_document,
};
use tearleads_engine::blobs::PureRustBulkCrypto;
use tearleads_engine::crdt::derive_peer_id;
use tearleads_engine::sync::http::SyncHttpClient;
use tearleads_host::account_store::NativeAccountStore;
use tearleads_host::clock_rng::{NativeClock, NativeRng};
use tearleads_host::keychain::KeychainBackend;
use tearleads_host::vfs::{VfsEntryKind, vfs_stat};

use crate::args::GlobalOptions;
use crate::error::CliError;
use crate::io_ctx::{
    CliEnv, CliIo, HttpPortFactory, open_sync_account_store, resolve_api_origin,
    resolve_credential, with_authenticated_session,
};
use crate::online_sync::{OnlineSyncMode, OnlineSyncParams, sync_account_online};
use crate::online_sync_keys::{BootstrapSessionParams, CliSyncSession, DOCUMENTS_APP_KIND};
use crate::online_sync_orgs::{
    PrincipalSyncTarget, fetch_organization_memberships, select_target_organizations,
    sync_principal_and_unwrap_with_refusals,
};
use crate::trace::{Tracer, TracingHttpPort};

/// One resolved document and the sync session that can verify it: device chain
/// and principal policies of the selected organizations are already synced.
pub(super) struct DocumentSession {
    pub(super) local_id: String,
    pub(super) document_id: String,
    pub(super) now_iso: String,
    pub(super) sync: CliSyncSession,
}

/// Signs in, resolves `target` (syncing the account first when it is not stored
/// locally), prepares its [`DocumentSession`], runs `work`, and signs out.
///
/// # Errors
/// Returns [`CliError`] on credential, lookup, network, crypto, or `work` failure.
pub(super) fn with_document_session<K, F, I, T, W>(
    env: &mut CliEnv<K, F>,
    global: &GlobalOptions,
    target: &str,
    tracer: &Tracer,
    io: &mut I,
    work: W,
) -> Result<T, CliError>
where
    K: KeychainBackend,
    F: HttpPortFactory,
    I: CliIo,
    W: FnOnce(
        &mut NativeAccountStore,
        &mut SyncHttpClient<'_, TracingHttpPort<F::Port>, NativeClock>,
        &mut NativeRng,
        DocumentSession,
    ) -> Result<T, CliError>,
{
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
            let params = OnlineSyncParams {
                user_id: &auth.session.user_id,
                derived: &cred.derived,
                requested_org_id: global.org.as_deref(),
                mode: OnlineSyncMode::FullBackup {
                    include_blobs: false,
                },
                now_iso: &now_iso,
            };
            let (local_id, document_id) =
                ensure_document_target(&mut store, client, rng, global, target, &params, tracer)?;
            let sync = open_policy_synced_session(&mut store, client, rng, &params, tracer)?;
            work(
                &mut store,
                client,
                rng,
                DocumentSession {
                    local_id,
                    document_id,
                    now_iso: now_iso.clone(),
                    sync,
                },
            )
        },
    );
    store.close_now();
    res
}

fn ensure_document_target<H, K, R>(
    store: &mut NativeAccountStore,
    client: &mut SyncHttpClient<'_, H, K>,
    rng: &mut R,
    global: &GlobalOptions,
    target: &str,
    params: &OnlineSyncParams<'_>,
    tracer: &Tracer,
) -> Result<(String, String), CliError>
where
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
    R: RngPort + ?Sized,
{
    if !global.ephemeral
        && let Ok(found) = resolve_document_target(store.db_mut(), target)
    {
        return Ok(found);
    }
    let _ = sync_account_online(store, client, rng, params, tracer)?;
    resolve_document_target(store.db_mut(), target)
}

fn open_policy_synced_session<H, K, R>(
    store: &mut NativeAccountStore,
    client: &mut SyncHttpClient<'_, H, K>,
    rng: &mut R,
    params: &OnlineSyncParams<'_>,
    tracer: &Tracer,
) -> Result<CliSyncSession, CliError>
where
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
    R: RngPort + ?Sized,
{
    let mut peer_seed = [0_u8; 32];
    rng.fill_bytes(&mut peer_seed)
        .map_err(|e| CliError::Runtime(e.to_string()))?;
    let own_peer_id = derive_peer_id(&peer_seed);
    let mut session = tracer.span("sync device chain", || {
        CliSyncSession::bootstrap(
            store.db_mut(),
            client,
            &PureRustBulkCrypto,
            BootstrapSessionParams {
                derived: params.derived,
                own_user_id: params.user_id,
                organization_id: "",
                own_peer_id,
                now_iso: params.now_iso,
            },
        )
    })?;
    let selected = tracer.span("read memberships", || {
        let memberships = fetch_organization_memberships(client)?;
        select_target_organizations(&memberships, params.requested_org_id)
    })?;
    tracer.span("sync principal policies", || {
        for membership in &selected.selected {
            sync_principal_and_unwrap_with_refusals(
                &mut session,
                store.db_mut(),
                client,
                PrincipalSyncTarget::organization(&membership.organization_id),
                params.now_iso,
                None,
            )?;
        }
        Ok::<(), CliError>(())
    })?;
    Ok(session)
}

/// Resolves a VFS path, local id, or server id to `(local_id, document_id)`.
fn resolve_document_target<S: StoragePort + ?Sized>(
    storage: &mut S,
    target: &str,
) -> Result<(String, String), CliError> {
    let trimmed = target.trim();
    if trimmed.is_empty() {
        return Err(CliError::Usage(
            "document target cannot be empty".to_owned(),
        ));
    }
    if trimmed.starts_with('/') {
        let attr = vfs_stat(storage, trimmed)?;
        if attr.kind != VfsEntryKind::File || attr.entity_id.contains(':') {
            return Err(CliError::Usage(format!(
                "'{trimmed}' is not a document VFS path"
            )));
        }
        let doc = get_document(storage, DOCUMENTS_APP_KIND, &attr.entity_id)?.ok_or_else(|| {
            CliError::Runtime(format!("document '{trimmed}' not found in local store"))
        })?;
        return synced_document_ids(doc);
    }
    if let Some(doc) = get_document(storage, DOCUMENTS_APP_KIND, trimmed)? {
        return synced_document_ids(doc);
    }
    if let Some(doc) = find_document_by_server_id(storage, DOCUMENTS_APP_KIND, trimmed)? {
        return Ok((doc.local_id, trimmed.to_owned()));
    }
    Err(CliError::Runtime(format!(
        "document '{trimmed}' was not found in the local store"
    )))
}

fn synced_document_ids(doc: DocumentRecord) -> Result<(String, String), CliError> {
    match doc.document_id.filter(|id| !id.is_empty()) {
        Some(document_id) => Ok((doc.local_id, document_id)),
        None => Err(CliError::Runtime(format!(
            "document '{}' has not been synced to the server yet",
            doc.local_id
        ))),
    }
}
