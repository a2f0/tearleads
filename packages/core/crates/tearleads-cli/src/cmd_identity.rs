//! Identity & Keychain management commands (`login`, `identities`, `switch`, `logout`).

use tearleads_host::disk_paths::{clear_store, clear_target_stores, store_location};
use tearleads_host::identity_index::{SavedIdentity, normalize_identity_label};
use tearleads_host::keychain::KeychainBackend;

use crate::args::GlobalOptions;
use crate::error::CliError;
use crate::io_ctx::{
    CliEnv, CliIo, DerivedIdentity, HttpPortFactory, derive_identity_from_phrase, printable,
    resolve_api_origin, short_fingerprint, with_authenticated_session,
};
use crate::trace::Tracer;

/// `tearleads login [--label <label>] [--env <target>]`.
///
/// Validates the 24-word BIP-39 recovery key, verifies it against the target
/// API (revoking the probe session immediately), and saves it in the OS Keychain.
///
/// # Errors
/// Returns [`CliError`] on invalid recovery key, label conflict, API auth
/// failure, or Keychain write error.
pub(crate) fn run_login<K: KeychainBackend, F: HttpPortFactory, I: CliIo>(
    env: &mut CliEnv<K, F>,
    global: &GlobalOptions,
    label: Option<&str>,
    tracer: &Tracer,
    io: &mut I,
) -> Result<(), CliError> {
    let normalized_label = label.map(normalize_identity_label).transpose()?;
    let secret = io.read_secret("Recovery key: ")?;
    let derived = derive_identity_from_phrase(&secret)?;

    // Check label conflict before hitting the API.
    if let Some(ref lbl) = normalized_label {
        let existing = env.key_store.read_index(global.target)?;
        if existing.identities.iter().any(|entry| {
            entry.signing_fingerprint != derived.signing_fingerprint
                && entry.label.as_deref() == Some(lbl.as_str())
        }) {
            return Err(CliError::Runtime(format!(
                "label '{lbl}' is already used by another identity on {}",
                global.target
            )));
        }
    }

    let api_origin = resolve_api_origin(env, global).to_owned();
    let user_id = with_authenticated_session(
        env,
        &api_origin,
        &derived,
        None,
        tracer,
        io,
        |_client, auth, _rng| Ok(auth.session.user_id.clone()),
    )?;

    save_identity(
        env,
        global,
        &derived,
        normalized_label.as_deref(),
        &user_id,
        tracer,
        io,
    )
}

/// Saves the recovery key in the key store, and reports the saved identity.
pub(crate) fn save_identity<K: KeychainBackend, F: HttpPortFactory, I: CliIo>(
    env: &CliEnv<K, F>,
    global: &GlobalOptions,
    derived: &DerivedIdentity,
    label: Option<&str>,
    user_id: &str,
    tracer: &Tracer,
    io: &mut I,
) -> Result<(), CliError> {
    let saved = SavedIdentity {
        signing_fingerprint: derived.signing_fingerprint.clone(),
        user_id: user_id.to_owned(),
        label: label.map(str::to_owned),
    };
    let _ = tracer.span(
        &format!("save recovery key in {}", env.key_store.label()),
        || {
            env.key_store
                .save_identity(global.target, saved, &derived.normalized_phrase)
                .map_err(CliError::from)
        },
    )?;

    let label_note = label.map_or_else(String::new, |l| format!(" ({l})"));
    io.write_stdout_line(&printable(&format!(
        "Saved {} identity {}{} for user {} in {}.",
        global.target,
        short_fingerprint(&derived.signing_fingerprint),
        label_note,
        user_id,
        env.key_store.label()
    )))?;
    Ok(())
}

/// `tearleads identities [--env <target>]`.
///
/// # Errors
/// Returns [`CliError`] on Keychain read or output failure.
pub(crate) fn run_identities<K: KeychainBackend, F: HttpPortFactory, I: CliIo>(
    env: &CliEnv<K, F>,
    global: &GlobalOptions,
    io: &mut I,
) -> Result<(), CliError> {
    let idx = env.key_store.read_index(global.target)?;
    if idx.identities.is_empty() {
        io.write_stdout_line(&format!(
            "No {} identities are saved in {}.",
            global.target,
            env.key_store.label()
        ))?;
        return Ok(());
    }
    for entry in &idx.identities {
        let marker = if idx.active.as_deref() == Some(entry.signing_fingerprint.as_str()) {
            "*"
        } else {
            " "
        };
        let label_part = entry
            .label
            .as_deref()
            .map_or_else(String::new, |l| format!("  {l}"));
        io.write_stdout_line(&printable(&format!(
            "{marker} {}  {}{}",
            short_fingerprint(&entry.signing_fingerprint),
            entry.user_id,
            label_part
        )))?;
    }
    Ok(())
}

/// `tearleads switch <identity> [--env <target>]`.
///
/// # Errors
/// Returns [`CliError`] if the selector is unknown/ambiguous or Keychain write fails.
pub(crate) fn run_switch<K: KeychainBackend, F: HttpPortFactory, I: CliIo>(
    env: &CliEnv<K, F>,
    global: &GlobalOptions,
    selector: &str,
    io: &mut I,
) -> Result<(), CliError> {
    let chosen = env.key_store.switch_active(global.target, selector)?;
    let label_note = chosen
        .label
        .as_deref()
        .map_or_else(String::new, |l| format!(" ({l})"));
    io.write_stdout_line(&printable(&format!(
        "Switched active {} identity to {}{} ({}).",
        global.target,
        short_fingerprint(&chosen.signing_fingerprint),
        label_note,
        chosen.user_id
    )))?;
    Ok(())
}

/// `tearleads logout [<identity> | --all] [--env <target>]`.
///
/// Removes the recovery key(s) from OS Keychain AND clears their lock-guarded
/// local encrypted stores.
///
/// # Errors
/// Returns [`CliError`] on unresolved selector, Keychain failure, or store busy.
pub(crate) fn run_logout<K: KeychainBackend, F: HttpPortFactory, I: CliIo>(
    env: &CliEnv<K, F>,
    global: &GlobalOptions,
    selector: Option<&str>,
    all: bool,
    io: &mut I,
) -> Result<(), CliError> {
    if all {
        // Delete Keychain keys FIRST so a locked/busy local store never leaves
        // recovery keys behind.
        let removed_keys = env.key_store.remove_all(global.target)?;
        io.write_stdout_line(&format!(
            "Removed {removed_keys} saved {} identit{} from {}.",
            global.target,
            if removed_keys == 1 { "y" } else { "ies" },
            env.key_store.label()
        ))?;
        if let Some(ref dir) = env.data_dir {
            let removed_stores = clear_target_stores(dir, global.target).map_err(|err| {
                CliError::Runtime(format!(
                    "removed saved credentials from {}, but failed to clear local stores ({err}); run `tearleads storage clear --env {}` once the other command finishes",
                    env.key_store.label(),
                    global.target
                ))
            })?;
            if removed_stores > 0 {
                io.write_stdout_line(&format!("Cleared {removed_stores} local store(s)."))?;
            }
        }
        return Ok(());
    }

    let effective_selector = selector.or(global.identity.as_deref());
    let chosen = env
        .key_store
        .resolve_identity(global.target, effective_selector)?;

    // Delete the Keychain entry FIRST so a busy local store never leaves the
    // recovery key behind.
    let _ = env
        .key_store
        .remove_identity(global.target, &chosen.signing_fingerprint)?;
    io.write_stdout_line(&printable(&format!(
        "Logged out {} identity {} from {}.",
        global.target,
        short_fingerprint(&chosen.signing_fingerprint),
        env.key_store.label()
    )))?;
    if let Some(ref data_dir) = env.data_dir {
        let loc = store_location(data_dir, global.target, &chosen.signing_fingerprint)?;
        let _ = clear_store(&loc).map_err(|err| {
            CliError::Runtime(format!(
                "removed saved credentials from {}, but failed to clear local store ({err}); run `tearleads storage clear --env {}` once the other command finishes",
                env.key_store.label(),
                global.target
            ))
        })?;
    }
    Ok(())
}
