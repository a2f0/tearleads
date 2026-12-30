//! Standalone native Rust transparency log monitor and auditor commands
//! (`tearleads transparency verify-manifest|pins|audit`, `#3771`).

mod audit;
mod consistency;
mod entries;
mod http;
mod lineage;
mod report;
#[cfg(test)]
mod tests;

use std::fs::File;
use std::io::Read as _;
use std::path::Path;

use tearleads_client::repos::transparency_pins::list_transparency_log_pins;
use tearleads_core::transparency::{TransparencyTrustManifest, parse_transparency_trust_manifest};
use tearleads_host::keychain::KeychainBackend;

use crate::args::{
    Command, FLAG_JSON, FlagValues, GlobalOptions, TransparencyCommand, expect_max_args,
};
use crate::error::CliError;
use crate::io_ctx::{
    CliEnv, CliIo, HttpPortFactory, TRANSPARENCY_MANIFEST_ENV_VAR, load_env_transparency_manifest,
    open_account_store, resolve_credential,
};
use crate::trace::Tracer;

use self::audit::run_transparency_audit;
use self::report::{write_manifest_report, write_pins_report};

const MAX_TRUST_MANIFEST_BYTES: u64 = 4 * 1024 * 1024;

/// Builds `Command::Transparency(...)` from parsed CLI flags and positionals.
pub(crate) fn build_transparency_command(
    rest: &[String],
    p: &FlagValues,
) -> Result<Command, CliError> {
    let Some(sub) = rest.first().map(String::as_str) else {
        return Err(CliError::Usage(
            "transparency requires a subcommand: verify-manifest, pins, or audit".to_owned(),
        ));
    };
    let tail = rest.get(1..).unwrap_or(&[]);
    match sub {
        "verify-manifest" => {
            expect_max_args("transparency verify-manifest", tail, 0)?;
            Ok(Command::Transparency(TransparencyCommand::VerifyManifest {
                trust_manifest: p.trust_manifest.clone(),
                json: p.has(FLAG_JSON),
            }))
        }
        "pins" => {
            expect_max_args("transparency pins", tail, 0)?;
            Ok(Command::Transparency(TransparencyCommand::Pins {
                json: p.has(FLAG_JSON),
            }))
        }
        "audit" => {
            expect_max_args("transparency audit", tail, 0)?;
            Ok(Command::Transparency(TransparencyCommand::Audit {
                trust_manifest: p.trust_manifest.clone(),
                json: p.has(FLAG_JSON),
            }))
        }
        other => Err(CliError::Usage(format!(
            "unknown transparency subcommand '{other}' (expected verify-manifest, pins, or audit)"
        ))),
    }
}

/// Executes `tearleads transparency <verify-manifest|pins|audit>`.
///
/// # Errors
/// Returns [`CliError`] on invalid manifest, storage/keychain failure, HTTP
/// failure, or cryptographic verification refusal.
pub(crate) fn run_transparency<K: KeychainBackend, F: HttpPortFactory, I: CliIo>(
    env: &mut CliEnv<K, F>,
    global: &GlobalOptions,
    sub: &TransparencyCommand,
    tracer: &Tracer,
    io: &mut I,
) -> Result<(), CliError> {
    match sub {
        TransparencyCommand::VerifyManifest {
            trust_manifest,
            json,
        } => {
            let (manifest, source) = load_required_trust_manifest(trust_manifest.as_deref())?;
            write_manifest_report(&manifest, &source, *json, io)
        }
        TransparencyCommand::Pins { json } => run_transparency_pins(env, global, *json, io),
        TransparencyCommand::Audit {
            trust_manifest,
            json,
        } => {
            let (manifest, _source) = load_required_trust_manifest(trust_manifest.as_deref())?;
            run_transparency_audit(env, global, &manifest, *json, tracer, io)
        }
    }
}

fn run_transparency_pins<K: KeychainBackend, F: HttpPortFactory, I: CliIo>(
    env: &mut CliEnv<K, F>,
    global: &GlobalOptions,
    json_out: bool,
    io: &mut I,
) -> Result<(), CliError> {
    let cred = resolve_credential(env, global, io)?;
    let mut store = open_account_store(env, global, &cred)?;
    let pins = list_transparency_log_pins(store.db_mut())?;
    write_pins_report(&pins, json_out, io)
}

/// Loads a required [`TransparencyTrustManifest`] from `--trust-manifest <path>`
/// or `TEARLEADS_TRANSPARENCY_TRUST_MANIFEST_JSON`, failing closed if absent.
pub(super) fn load_required_trust_manifest(
    path: Option<&Path>,
) -> Result<(TransparencyTrustManifest, String), CliError> {
    if let Some(file_path) = path {
        let raw = read_bounded_manifest_file(file_path)?;
        let manifest = parse_transparency_trust_manifest(raw.trim()).map_err(|err| {
            CliError::Runtime(format!(
                "invalid transparency trust manifest '{}': {err}",
                file_path.display()
            ))
        })?;
        return Ok((manifest, file_path.display().to_string()));
    }
    let Some(manifest) = load_env_transparency_manifest()? else {
        return Err(CliError::Usage(format!(
            "a transparency trust manifest is required: pass --trust-manifest <path> or set {TRANSPARENCY_MANIFEST_ENV_VAR}"
        )));
    };
    Ok((manifest, TRANSPARENCY_MANIFEST_ENV_VAR.to_owned()))
}

fn read_bounded_manifest_file(path: &Path) -> Result<String, CliError> {
    let file = File::open(path).map_err(|err| {
        CliError::Runtime(format!(
            "failed to open transparency trust manifest '{}': {err}",
            path.display()
        ))
    })?;
    let mut raw = Vec::new();
    let _ = file
        .take(MAX_TRUST_MANIFEST_BYTES.saturating_add(1))
        .read_to_end(&mut raw)
        .map_err(|err| {
            CliError::Runtime(format!(
                "failed to read transparency trust manifest '{}': {err}",
                path.display()
            ))
        })?;
    if u64::try_from(raw.len()).unwrap_or(u64::MAX) > MAX_TRUST_MANIFEST_BYTES {
        return Err(CliError::Runtime(format!(
            "transparency trust manifest '{}' exceeds {MAX_TRUST_MANIFEST_BYTES}-byte limit",
            path.display()
        )));
    }
    String::from_utf8(raw).map_err(|err| {
        CliError::Runtime(format!(
            "transparency trust manifest '{}' is not valid UTF-8: {err}",
            path.display()
        ))
    })
}
