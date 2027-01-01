//! Account registration command (`tearleads register [--label <label>] [--accept-terms]`).
//!
//! Probes existing sign-in, enforces legal-terms acceptance, registers via
//! [`tearleads_engine::auth::register::register_user`], verifies sign-in, and
//! stores the recovery key in the native OS keychain when appropriate.

use tearleads_client::ports::ClockPort;
use tearleads_engine::auth::device_enrollment::RootKeyMaterial;
use tearleads_engine::auth::device_keys::{UserDeviceDescriptor, UserDevicePlatform};
use tearleads_engine::auth::register::{
    LEGAL_TERMS_VERSION, ProvisionedSystemContainerSpec, RegisterUserInput, RegisterUserOutcome,
    RegisteredIdentity, register_user,
};
use tearleads_engine::blobs::PureRustBulkCrypto;
use tearleads_engine::sync::SyncError;
use tearleads_engine::sync::auth::AuthenticatedSession;
use tearleads_host::account_store::NativeAccountStore;
use tearleads_host::clock_rng::{NativeClock, NativeRng};
use tearleads_host::identity_index::normalize_identity_label;
use tearleads_host::keychain::KeychainBackend;
use tearleads_host::targets::TargetName;

use crate::args::GlobalOptions;
use crate::cmd_identity::save_identity;
use crate::error::CliError;
use crate::io_ctx::{
    CliEnv, CliIo, DerivedIdentity, HttpPortFactory, derive_identity_from_phrase, printable,
    resolve_api_origin, with_authenticated_session,
};
use crate::trace::{Tracer, TracingHttpPort};

/// Published Privacy Policy URL matching `LEGAL_DOCUMENT_URLS.privacyPolicy`.
pub(crate) const PRIVACY_POLICY_URL: &str = "https://tearleads.com/privacy-policy/";
/// Published Terms of Service URL matching `LEGAL_DOCUMENT_URLS.termsOfService`.
pub(crate) const TERMS_OF_SERVICE_URL: &str = "https://tearleads.com/terms-of-service/";
/// Refusal message emitted when legal terms are not accepted, matching `legalTerms.ts`.
pub(crate) const LEGAL_TERMS_REQUIRED_MESSAGE: &str = "Creating an account requires agreeing to the Privacy Policy and Terms of Service. Review them, then answer yes, or pass --accept-terms.";

/// System-container slot namespace matching `ORGANIZATION_TRASH_SLOT_NAMESPACE`.
pub(crate) const TRASH_SLOT_NAMESPACE: &str = "tearleads.organization-trash";
/// System-container display name matching `EXPLORER_TRASH_CONTAINER_NAME`.
pub(crate) const TRASH_CONTAINER_NAME: &str = "Trash";
/// System-container icon slug matching `EXPLORER_TRASH_CONTAINER_ICON`.
pub(crate) const TRASH_CONTAINER_ICON: &str = "theme:trash";

/// `tearleads register [--label <label>] [--accept-terms]`.
///
/// Probes sign-in first so an already-registered recovery key reports cleanly
/// without attempting duplicate registration or prompting for legal terms. For
/// a new identity, enforces legal-terms acceptance (`--accept-terms` required
/// when stdin is non-TTY; interactive `"yes"` confirmation on TTY), calls
/// `POST /auth/register` with the provisioned Trash system container and CLI
/// device descriptor, verifies the new account by signing in (and revoking the
/// verification session), and saves the identity in the OS Keychain unless
/// `--key-stdin` or `--api-url` is set.
///
/// # Errors
/// Returns [`CliError`] on invalid recovery key or label, label conflict,
/// declined or outdated legal terms, API/registration failure, or Keychain
/// write failure.
pub(crate) fn run_register<K: KeychainBackend, F: HttpPortFactory, I: CliIo>(
    env: &mut CliEnv<K, F>,
    global: &GlobalOptions,
    label: Option<&str>,
    accept_terms: bool,
    tracer: &Tracer,
    io: &mut I,
) -> Result<(), CliError> {
    let persist_to_keychain = !global.key_stdin && global.api_url.is_none();
    let normalized_label = if persist_to_keychain {
        label.map(normalize_identity_label).transpose()?
    } else {
        None
    };

    let secret = io.read_secret("Recovery key: ")?;
    let derived = tracer.span("derive keys from recovery key", || {
        derive_identity_from_phrase(&secret)
    })?;

    // Verify keychain availability (and label conflicts) before hitting the API
    // or asking for legal terms so platforms without a configured keychain fail
    // fast instead of registering an unsaved account.
    if persist_to_keychain {
        check_keychain_ready(
            env,
            global,
            &derived.signing_fingerprint,
            normalized_label.as_deref(),
        )?;
    }

    let api_origin = resolve_api_origin(env, global).to_owned();
    let api_label = global
        .api_url
        .as_deref()
        .unwrap_or_else(|| global.target.as_str());

    let (created, user_id) = match probe_existing_account(env, &api_origin, &derived, tracer, io) {
        Ok(existing_uid) => (false, existing_uid),
        Err(err) if is_unknown_account_error(&err) => {
            let accepted_version = agree_to_legal_terms(accept_terms, io)?;
            let registered = create_account(
                env,
                global,
                &api_origin,
                &derived,
                accepted_version,
                tracer,
                io,
            )?;
            let verified_uid = with_authenticated_session(
                env,
                &api_origin,
                &derived,
                Some(&registered.user_id),
                tracer,
                io,
                |_client, auth, _rng| verify_authenticated_account(auth, Some(&registered)),
            )?;
            (true, verified_uid)
        }
        Err(err) => return Err(err),
    };

    let summary_line = if created {
        format!("Registered {user_id} on {api_label}.")
    } else {
        format!("This recovery key already has an account on {api_label}: {user_id}.")
    };
    io.write_stdout_line(&printable(&summary_line))?;

    if !persist_to_keychain {
        return Ok(());
    }

    save_identity(
        env,
        global,
        &derived,
        normalized_label.as_deref(),
        &user_id,
        tracer,
        io,
    )?;
    Ok(())
}

fn check_keychain_ready<K: KeychainBackend, F: HttpPortFactory>(
    env: &CliEnv<K, F>,
    global: &GlobalOptions,
    signing_fingerprint: &str,
    label: Option<&str>,
) -> Result<(), CliError> {
    let existing = env.key_store.read_index(global.target)?;
    if let Some(lbl) = label
        && existing.identities.iter().any(|entry| {
            entry.signing_fingerprint != signing_fingerprint && entry.label.as_deref() == Some(lbl)
        })
    {
        return Err(CliError::Runtime(format!(
            "label '{lbl}' is already used by another identity on {}",
            global.target
        )));
    }
    Ok(())
}

pub(crate) fn probe_existing_account<K: KeychainBackend, F: HttpPortFactory, I: CliIo>(
    env: &mut CliEnv<K, F>,
    api_origin: &str,
    derived: &DerivedIdentity,
    tracer: &Tracer,
    io: &mut I,
) -> Result<String, CliError> {
    with_authenticated_session(
        env,
        api_origin,
        derived,
        None,
        tracer,
        io,
        |_client, auth, _rng| verify_authenticated_account(auth, None),
    )
}

pub(crate) const fn is_unknown_account_error(err: &CliError) -> bool {
    matches!(err, CliError::Sync(SyncError::HttpStatus(http)) if http.status == 404)
}

pub(crate) fn verify_authenticated_account(
    auth: &AuthenticatedSession,
    expected: Option<&RegisteredIdentity>,
) -> Result<String, CliError> {
    let organization_id = auth.organization_id.as_deref().ok_or_else(|| {
        CliError::Runtime("the API did not return the account's organization".to_owned())
    })?;
    let root_container_id = auth.root_container_id.as_deref().ok_or_else(|| {
        CliError::Runtime("the API did not return the account's root container".to_owned())
    })?;
    if let Some(reg) = expected
        && (auth.session.user_id != reg.user_id
            || organization_id != reg.organization_id
            || root_container_id != reg.root_container_id)
    {
        return Err(CliError::Runtime(
            "the API returned a different account identity after registration".to_owned(),
        ));
    }
    Ok(auth.session.user_id.clone())
}

pub(crate) fn agree_to_legal_terms<I: CliIo>(
    accept_terms: bool,
    io: &mut I,
) -> Result<&'static str, CliError> {
    io.write_stderr_line(&format!(
        "Creating an account means agreeing to the Tearleads Privacy Policy and Terms of Service (effective {LEGAL_TERMS_VERSION}):"
    ))?;
    io.write_stderr_line(&format!("  {PRIVACY_POLICY_URL}"))?;
    io.write_stderr_line(&format!("  {TERMS_OF_SERVICE_URL}"))?;

    if accept_terms {
        io.write_stderr_line("Agreed with --accept-terms.")?;
        return Ok(LEGAL_TERMS_VERSION);
    }

    if !io.stdin_is_terminal() {
        return Err(CliError::Runtime(LEGAL_TERMS_REQUIRED_MESSAGE.to_owned()));
    }

    match io.read_line("Type yes to agree: ") {
        Ok(answer) if answer.trim().eq_ignore_ascii_case("yes") => Ok(LEGAL_TERMS_VERSION),
        Ok(_) | Err(CliError::Runtime(_)) => {
            Err(CliError::Runtime(LEGAL_TERMS_REQUIRED_MESSAGE.to_owned()))
        }
        Err(err) => Err(err),
    }
}

pub(crate) fn create_account<K: KeychainBackend, F: HttpPortFactory, I: CliIo>(
    env: &mut CliEnv<K, F>,
    global: &GlobalOptions,
    api_origin: &str,
    derived: &DerivedIdentity,
    accepted_legal_terms_version: &str,
    tracer: &Tracer,
    io: &mut I,
) -> Result<RegisteredIdentity, CliError> {
    register_identity(
        &env.http_factory,
        env.clock,
        &mut env.rng,
        &AccountRegistration {
            target: global.target,
            api_origin,
            derived,
            accepted_legal_terms_version,
            span: "register",
        },
        tracer,
        io,
    )
}

/// The account that [`register_identity`] creates.
pub(crate) struct AccountRegistration<'a> {
    pub(crate) target: TargetName,
    pub(crate) api_origin: &'a str,
    pub(crate) derived: &'a DerivedIdentity,
    pub(crate) accepted_legal_terms_version: &'a str,
    /// The name of the trace span.
    pub(crate) span: &'a str,
}

/// Registers an account with the provisioned Trash system container.
pub(crate) fn register_identity<F: HttpPortFactory, I: CliIo>(
    http_factory: &F,
    clock: NativeClock,
    rng: &mut NativeRng,
    registration: &AccountRegistration<'_>,
    tracer: &Tracer,
    io: &mut I,
) -> Result<RegisteredIdentity, CliError> {
    let derived = registration.derived;
    let raw_http = http_factory.create(registration.api_origin)?;
    let mut http = TracingHttpPort::new(raw_http, registration.api_origin, tracer.clone());
    let mut client =
        crate::io_ctx::new_cli_sync_client(registration.api_origin, &mut http, &clock, tracer)?;

    let now_ms = i64::try_from(clock.now_ms()).unwrap_or(i64::MAX);
    let now_iso = clock.now_iso();
    let mut store = NativeAccountStore::open_ephemeral(
        registration.target,
        &derived.signing_fingerprint,
        now_ms,
    )?;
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
        accepted_legal_terms_version: registration.accepted_legal_terms_version,
        user_id: None,
        root_container_id: None,
        device_label: None,
        device_descriptor: Some(&device_descriptor),
        organization_profile_name: None,
        roster_profile_nickname: None,
        system_containers: &system_containers,
        now_iso: &now_iso,
    };

    let outcome = tracer.span(registration.span, || {
        register_user(store.db_mut(), &mut client, &crypto, rng, &input).map_err(CliError::from)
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

/// Builds the CLI [`UserDeviceDescriptor`] for the current host OS and version.
#[must_use]
pub(crate) fn cli_device_descriptor() -> UserDeviceDescriptor {
    let os = match std::env::consts::OS {
        "macos" => Some("macOS".to_owned()),
        "linux" => Some("Linux".to_owned()),
        "windows" => Some("Windows".to_owned()),
        "freebsd" => Some("FreeBSD".to_owned()),
        _ => None,
    };
    UserDeviceDescriptor {
        platform: UserDevicePlatform::Cli,
        os,
    }
}
