//! A signed-in session over an account store, as most online commands use it.

use tearleads_engine::sync::auth::AuthenticatedSession;
use tearleads_engine::sync::http::SyncHttpClient;
use tearleads_host::account_store::NativeAccountStore;
use tearleads_host::clock_rng::{NativeClock, NativeRng};
use tearleads_host::keychain::KeychainBackend;

use crate::args::GlobalOptions;
use crate::error::CliError;
use crate::io_ctx::{
    CliEnv, CliIo, DerivedIdentity, HttpPortFactory, LoadedCredential, resolve_api_origin,
    with_authenticated_session,
};
use crate::online_sync::{OnlineSyncMode, OnlineSyncParams};
use crate::sync_transfer::ResolvePersonalAccountParams;
use crate::trace::{Tracer, TracingHttpPort};

/// What the work of a signed-in command reads besides the store and the client.
pub(crate) struct StoreSession<'a> {
    pub(crate) auth: &'a AuthenticatedSession,
    pub(crate) derived: &'a DerivedIdentity,
    pub(crate) global: &'a GlobalOptions,
    pub(crate) api_origin: &'a str,
    /// The time at which the command opened its store.
    pub(crate) now_iso: &'a str,
    pub(crate) tracer: &'a Tracer,
}

impl<'a> StoreSession<'a> {
    /// Parameters for syncing the account to the depth of `mode`.
    pub(crate) fn sync_params(&self, mode: OnlineSyncMode) -> OnlineSyncParams<'a> {
        OnlineSyncParams {
            user_id: &self.auth.session.user_id,
            derived: self.derived,
            requested_org_id: self.global.org.as_deref(),
            mode,
            now_iso: self.now_iso,
        }
    }

    /// Parameters for resolving the personal account on behalf of `command_name`.
    pub(crate) fn account_params(&self, command_name: &'a str) -> ResolvePersonalAccountParams<'a> {
        ResolvePersonalAccountParams::new(
            self.auth,
            self.derived,
            self.global.org.as_deref(),
            command_name,
            self.now_iso,
        )
    }
}

/// Opens the store a command works on, such as
/// [`open_sync_account_store`](crate::io_ctx::open_sync_account_store).
type OpenStore<K, F> =
    fn(&CliEnv<K, F>, &GlobalOptions, &LoadedCredential) -> Result<NativeAccountStore, CliError>;

/// Opens a store with `open`, signs in as `cred`, and runs `work` with both. Signs out and
/// closes the store before returning, also when `work` fails.
///
/// # Errors
/// Returns [`CliError`] if the store cannot be opened, signing in fails, or `work` fails.
pub(crate) fn with_store_session<K, F, I, T, W>(
    env: &mut CliEnv<K, F>,
    global: &GlobalOptions,
    cred: &LoadedCredential,
    open: OpenStore<K, F>,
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
        &StoreSession<'_>,
    ) -> Result<T, CliError>,
{
    let api_origin = resolve_api_origin(env, global).to_owned();
    let now_iso = env.clock.now_iso();
    let mut store = open(env, global, cred)?;
    let result = with_authenticated_session(
        env,
        &api_origin,
        &cred.derived,
        cred.user_id(),
        tracer,
        io,
        |client, auth, rng| {
            let session = StoreSession {
                auth,
                derived: &cred.derived,
                global,
                api_origin: &api_origin,
                now_iso: &now_iso,
                tracer,
            };
            work(&mut store, client, rng, &session)
        },
    );
    store.close_now();
    result
}
