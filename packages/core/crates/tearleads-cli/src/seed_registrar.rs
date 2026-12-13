//! Native [`MemberRegistrar`] plugging [`tearleads_engine::auth::register::register_user`]
//! into `tearleads-engine`'s `seed --roster` and `seed-sync-refusals` workflows.

use std::time::Duration;

use tearleads_client::ports::ClockPort;
use tearleads_client::repos::identity_pins::{
    IdentityPinProvenance, TrustedUserIdentityPin, upsert_trusted_user_identity_pin,
};
use tearleads_core::hash::sha256_bytes;
use tearleads_core::keying::base64::{decode_canonical_base64, encode_canonical_base64};
use tearleads_engine::auth::device_enrollment::RootKeyMaterial;
use tearleads_engine::auth::register::{
    ProvisionedSystemContainerSpec, RegisterUserInput, RegisterUserOutcome, RegisteredIdentity,
    register_user,
};
use tearleads_engine::blobs::PureRustBulkCrypto;
use tearleads_engine::seed::SeedError;
use tearleads_engine::seed::roster::{MemberRegistrar, RegisteredSeedMember};
use tearleads_engine::sync::SyncError;
use tearleads_engine::sync::auth::{
    AuthenticateOptions, AuthenticatedSession, authenticate_with_signing_key, logout_session,
};
use tearleads_engine::sync::crypto::derive_user_encryption_key_pair;
use tearleads_engine::sync::device_chain::{SyncUserDeviceChainParams, sync_user_device_chain};
use tearleads_engine::sync::hex_lower;
use tearleads_engine::sync::http::SyncHttpClient;
use tearleads_host::account_store::NativeAccountStore;
use tearleads_host::clock_rng::{NativeClock, NativeRng};
use tearleads_host::targets::TargetName;

use crate::cmd_register::{
    TRASH_CONTAINER_ICON, TRASH_CONTAINER_NAME, TRASH_SLOT_NAMESPACE, agree_to_legal_terms,
    cli_device_descriptor, is_unknown_account_error, verify_authenticated_account,
};
use crate::error::CliError;
use crate::io_ctx::{
    CliIo, DerivedIdentity, HttpPortFactory, derive_identity_from_phrase, printable,
};
use crate::trace::{Tracer, TracingHttpPort};

/// Runs `work` inside a standalone authenticated session using an
/// [`HttpPortFactory`] directly (without borrowing `CliEnv`), always calling
/// `POST /auth/logout` on exit.
pub(crate) fn with_factory_session<F, I, T, W>(
    http_factory: &F,
    api_origin: &str,
    derived: &DerivedIdentity,
    expected_user_id: Option<&str>,
    tracer: &Tracer,
    io: &mut I,
    work: W,
) -> Result<T, CliError>
where
    F: HttpPortFactory,
    I: CliIo,
    W: FnOnce(
        &mut SyncHttpClient<'_, TracingHttpPort<F::Port>, NativeClock>,
        &AuthenticatedSession,
        &mut NativeRng,
        &mut I,
    ) -> Result<T, CliError>,
{
    let clock = NativeClock;
    let mut rng = NativeRng;
    let raw_http = http_factory.create(api_origin)?;
    let mut http = TracingHttpPort::new(raw_http, api_origin, tracer.clone());
    let mut client = SyncHttpClient::new(api_origin, &mut http, &clock)?;
    let wait_tracer = tracer.clone();
    client.set_preparation_wait_hook(move |delay_ms| {
        wait_tracer.event(&format!("waiting {delay_ms}ms for server preparation"));
        std::thread::sleep(Duration::from_millis(delay_ms.min(5_000)));
    });
    let auth = match tracer.span("sign in", || {
        authenticate_with_signing_key(
            &mut client,
            &mut rng,
            &derived.keys.signing_public_key,
            &derived.keys.signing_secret_key,
            &AuthenticateOptions {
                user_id: expected_user_id,
                ..AuthenticateOptions::default()
            },
        )
        .map_err(CliError::from)
    }) {
        Ok(auth) => auth,
        Err(err) => {
            tracer.flush(io);
            return Err(err);
        }
    };
    let result = work(&mut client, &auth, &mut rng, io);
    let logout_res = tracer.span("sign out", || {
        logout_session(&mut client).map_err(CliError::from)
    });
    tracer.flush(io);
    if let Err(logout_err) = logout_res {
        let _ = io.write_stderr_line(&printable(&format!(
            "Warning: failed to revoke CLI session via POST /auth/logout: {logout_err}"
        )));
    }
    result
}

/// Native CLI [`MemberRegistrar`] that probes sign-in for each derived member
/// recovery key, registers new accounts via `auth::register::register_user`
/// (requesting legal-terms agreement at most once per CLI invocation), and
/// resolves verified device-chain & user-encryption-key state.
pub(crate) struct CliMemberRegistrar<'a, F: HttpPortFactory, I: CliIo> {
    http_factory: &'a F,
    target: TargetName,
    api_origin: &'a str,
    accept_terms: bool,
    agreed_terms_version: Option<&'static str>,
    tracer: &'a Tracer,
    io: &'a mut I,
    deferred_error: Option<CliError>,
}

impl<'a, F: HttpPortFactory, I: CliIo> CliMemberRegistrar<'a, F, I> {
    /// Constructs a registrar bound to the active HTTP factory and target API.
    pub(crate) fn new(
        http_factory: &'a F,
        target: TargetName,
        api_origin: &'a str,
        accept_terms: bool,
        tracer: &'a Tracer,
        io: &'a mut I,
    ) -> Self {
        Self {
            http_factory,
            target,
            api_origin,
            accept_terms,
            agreed_terms_version: None,
            tracer,
            io,
            deferred_error: None,
        }
    }

    /// Takes any preserved [`CliError`] captured during `register_member`.
    pub(crate) fn take_deferred_error(&mut self) -> Option<CliError> {
        self.deferred_error.take()
    }

    /// Ensures the derived account for `recovery_key` exists on the API and
    /// returns its verified [`RegisteredSeedMember`] identity.
    pub(crate) fn ensure_registered(
        &mut self,
        recovery_key: &str,
    ) -> Result<RegisteredSeedMember, CliError> {
        let derived = derive_identity_from_phrase(recovery_key)?;
        self.tracer.event("seed roster: checking member account");
        match self.probe_existing_member(&derived) {
            Ok(member) => Ok(member),
            Err(err) if is_unknown_account_error(&err) => {
                self.tracer
                    .event("seed roster: registering new member account");
                self.create_new_member(&derived)
            }
            Err(err) => Err(err),
        }
    }

    fn ensure_terms_agreed(&mut self) -> Result<&'static str, CliError> {
        if let Some(version) = self.agreed_terms_version {
            return Ok(version);
        }
        let version = agree_to_legal_terms(self.accept_terms, self.io)?;
        self.agreed_terms_version = Some(version);
        Ok(version)
    }

    fn probe_existing_member(
        &mut self,
        derived: &DerivedIdentity,
    ) -> Result<RegisteredSeedMember, CliError> {
        let clock = NativeClock;
        let now_ms = i64::try_from(clock.now_ms()).unwrap_or(i64::MAX);
        let now_iso = clock.now_iso();
        let target = self.target;
        with_factory_session(
            self.http_factory,
            self.api_origin,
            derived,
            None,
            self.tracer,
            self.io,
            |client, auth, _rng, _io| {
                let user_id = verify_authenticated_account(auth, None)?;
                let organization_id = auth.organization_id.clone().ok_or_else(|| {
                    CliError::Runtime("missing member organization ID".to_owned())
                })?;
                let mut store = NativeAccountStore::open_ephemeral(
                    target,
                    &derived.signing_fingerprint,
                    now_ms,
                )?;
                let res = resolve_member_device_state(
                    store.db_mut(),
                    client,
                    derived,
                    &user_id,
                    &organization_id,
                    &now_iso,
                );
                store.close_now();
                res
            },
        )
    }

    fn create_new_member(
        &mut self,
        derived: &DerivedIdentity,
    ) -> Result<RegisteredSeedMember, CliError> {
        let accepted_version = self.ensure_terms_agreed()?;
        let registered = register_member_account(
            self.http_factory,
            self.target,
            self.api_origin,
            derived,
            accepted_version,
            self.tracer,
            self.io,
        )?;
        let _ = with_factory_session(
            self.http_factory,
            self.api_origin,
            derived,
            Some(&registered.user_id),
            self.tracer,
            self.io,
            |_client, auth, _rng, _io| verify_authenticated_account(auth, Some(&registered)),
        )?;
        let epoch1_pair = derive_user_encryption_key_pair(&registered.user_key_epoch1_secret)?;
        Ok(RegisteredSeedMember {
            created: true,
            user_id: registered.user_id,
            organization_id: registered.organization_id,
            device_id: registered.device_keys.device_id,
            signing_public_key: derived.keys.signing_public_key.clone(),
            encapsulation_public_key: derived.keys.encapsulation_public_key.clone(),
            user_encryption_public_key: epoch1_pair.public_key,
            user_device_state_hash: registered.device_chain_state_hash,
            user_key_epoch: 1,
        })
    }
}

impl<F: HttpPortFactory, I: CliIo> MemberRegistrar for CliMemberRegistrar<'_, F, I> {
    fn register_member(&mut self, recovery_key: &str) -> Result<RegisteredSeedMember, SeedError> {
        match self.ensure_registered(recovery_key) {
            Ok(member) => Ok(member),
            Err(CliError::Seed(seed_err)) => Err(seed_err),
            Err(CliError::Sync(sync_err)) => Err(SeedError::Sync(sync_err)),
            Err(other) => {
                let msg = other.to_string();
                self.deferred_error = Some(other);
                Err(SeedError::Sync(SyncError::Protocol(msg)))
            }
        }
    }
}

fn register_member_account<F: HttpPortFactory, I: CliIo>(
    http_factory: &F,
    target: TargetName,
    api_origin: &str,
    derived: &DerivedIdentity,
    accepted_legal_terms_version: &str,
    tracer: &Tracer,
    io: &mut I,
) -> Result<RegisteredIdentity, CliError> {
    let clock = NativeClock;
    let mut rng = NativeRng;
    let raw_http = http_factory.create(api_origin)?;
    let mut http = TracingHttpPort::new(raw_http, api_origin, tracer.clone());
    let mut client = SyncHttpClient::new(api_origin, &mut http, &clock)?;
    let wait_tracer = tracer.clone();
    client.set_preparation_wait_hook(move |delay_ms| {
        wait_tracer.event(&format!("waiting {delay_ms}ms for server preparation"));
        std::thread::sleep(Duration::from_millis(delay_ms.min(5_000)));
    });

    let now_ms = i64::try_from(clock.now_ms()).unwrap_or(i64::MAX);
    let now_iso = clock.now_iso();
    let mut store =
        NativeAccountStore::open_ephemeral(target, &derived.signing_fingerprint, now_ms)?;
    let root_keys = RootKeyMaterial {
        signing_public_key: derived.keys.signing_public_key.clone(),
        signing_secret_key: derived.keys.signing_secret_key.clone(),
        recovery_public_key: derived.keys.encapsulation_public_key.clone(),
        recovery_secret_key: derived.keys.encapsulation_secret_key.clone(),
    };
    let device_descriptor = cli_device_descriptor();
    let system_containers = [ProvisionedSystemContainerSpec {
        slot_namespace: TRASH_SLOT_NAMESPACE.to_owned(),
        name: TRASH_CONTAINER_NAME.to_owned(),
        icon: Some(TRASH_CONTAINER_ICON.to_owned()),
    }];
    let crypto = PureRustBulkCrypto;
    let input = RegisterUserInput {
        root_keys: &root_keys,
        accepted_legal_terms_version,
        user_id: None,
        root_container_id: None,
        device_label: None,
        device_descriptor: Some(&device_descriptor),
        organization_profile_name: None,
        roster_profile_nickname: None,
        system_containers: &system_containers,
        now_iso: &now_iso,
    };

    let outcome = tracer.span("register member", || {
        register_user(store.db_mut(), &mut client, &crypto, &mut rng, &input)
            .map_err(CliError::from)
    });
    store.close_now();
    tracer.flush(io);

    match outcome? {
        RegisterUserOutcome::Registered(registered) => Ok(*registered),
        RegisterUserOutcome::LegalTermsOutdated {
            accepted_version,
            message,
        } => Err(CliError::Runtime(format!(
            "legal terms version {accepted_version} is outdated ({message}); update tearleads to review and accept the current Privacy Policy and Terms of Service"
        ))),
        RegisterUserOutcome::DuplicateSigningKey { message } => Err(CliError::Runtime(format!(
            "the API refused registration because this recovery key is already registered ({message})"
        ))),
    }
}

fn resolve_member_device_state<S, H, K>(
    storage: &mut S,
    client: &mut SyncHttpClient<'_, H, K>,
    derived: &DerivedIdentity,
    user_id: &str,
    organization_id: &str,
    now_iso: &str,
) -> Result<RegisteredSeedMember, CliError>
where
    S: tearleads_client::ports::StoragePort + ?Sized,
    H: tearleads_client::ports::HttpPort + ?Sized,
    K: ClockPort + ?Sized,
{
    let root_enc_fp = hex_lower(&sha256_bytes(&derived.keys.encapsulation_public_key));
    let _ = upsert_trusted_user_identity_pin(
        storage,
        &TrustedUserIdentityPin {
            identity_trust_domain: client.api_origin().to_owned(),
            user_id: user_id.to_owned(),
            format_version: 1,
            signing_suite: "ML-DSA-87".to_owned(),
            signing_public_key: encode_canonical_base64(&derived.keys.signing_public_key),
            signing_key_fingerprint: derived.signing_fingerprint.clone(),
            encapsulation_suite: "ML-KEM-1024".to_owned(),
            encapsulation_public_key: encode_canonical_base64(
                &derived.keys.encapsulation_public_key,
            ),
            encapsulation_key_fingerprint: root_enc_fp,
            first_seen_at: now_iso.to_owned(),
            provenance: IdentityPinProvenance::SelfPin,
        },
    )?;

    let synced = sync_user_device_chain(
        storage,
        client,
        SyncUserDeviceChainParams {
            user_id,
            root_signing_public_key: &derived.keys.signing_public_key,
            root_recovery_public_key: &derived.keys.encapsulation_public_key,
            starting_chain: None,
            now_iso,
        },
    )?;
    let last_epoch = synced.advance.opened_key_epochs.last().ok_or_else(|| {
        SyncError::Protocol(format!(
            "member {user_id} device chain opened no user key epochs"
        ))
    })?;
    let user_encryption_public_key =
        decode_canonical_base64(&last_epoch.user_encryption_public_key).ok_or_else(|| {
            SyncError::Crypto("member userEncryptionPublicKey is invalid base64".to_owned())
        })?;
    let user_key_epoch = tearleads_engine::sync::f64_to_u64(last_epoch.key_epoch)?;
    let device_id = synced.chain.devices.first().map_or_else(
        || format!("signing-key:{}", derived.signing_fingerprint),
        |d| d.device_id.clone(),
    );

    Ok(RegisteredSeedMember {
        created: false,
        user_id: user_id.to_owned(),
        organization_id: organization_id.to_owned(),
        device_id,
        signing_public_key: derived.keys.signing_public_key.clone(),
        encapsulation_public_key: derived.keys.encapsulation_public_key.clone(),
        user_encryption_public_key,
        user_device_state_hash: synced.checkpoint.state_hash,
        user_key_epoch,
    })
}
