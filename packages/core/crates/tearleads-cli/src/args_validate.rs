//! Flag-scoping and global flag combination validation for [`crate::args`].

use crate::args::{
    Command, FLAG_ACCEPT_TERMS, FLAG_ALL, FLAG_ENV_SET, FLAG_FORCE, FLAG_INSPECT, FLAG_JSON,
    FLAG_NO_BLOBS, FLAG_NO_PASSWORD, FLAG_OFFLINE, FLAG_ROSTER, FLAG_SKIP_REMOTE, FlagValues,
    ProvenanceCommand, TransparencyCommand,
};
use crate::error::CliError;

pub(crate) fn validate_global_combinations(p: &FlagValues) -> Result<(), CliError> {
    refuse_if(
        p.global.api_url.is_some() && p.has(FLAG_ENV_SET),
        "--api-url cannot be combined with --env",
    )?;
    refuse_if(
        p.global.api_url.is_some() && !p.global.key_stdin,
        "--api-url requires --key-stdin so saved target keys are never sent to another origin",
    )?;
    refuse_if(
        p.global.key_stdin && p.global.identity.is_some(),
        "--key-stdin cannot be combined with --identity",
    )?;
    Ok(())
}

pub(crate) fn validate_flag_scoping(p: &FlagValues, command: &Command) -> Result<(), CliError> {
    validate_offline_flag(p, command)?;
    validate_session_flags(p, command)?;
    validate_command_specific_flags(p, command)?;
    validate_identity_flag(p, command)
}

fn validate_offline_flag(p: &FlagValues, command: &Command) -> Result<(), CliError> {
    if !p.has(FLAG_OFFLINE) {
        return Ok(());
    }
    refuse_if(
        !matches!(
            command,
            Command::Backup { .. } | Command::Ls { .. } | Command::Attribution { .. }
        ),
        "--offline is only supported on `backup`, `ls`, and `attribution`",
    )?;
    refuse_if(
        p.global.ephemeral,
        "--offline cannot be combined with --ephemeral",
    )?;
    refuse_if(
        p.global.key_stdin,
        "--offline cannot be combined with --key-stdin",
    )?;
    refuse_if(
        p.global.api_url.is_some(),
        "--offline cannot be combined with --api-url",
    )?;
    refuse_if(
        p.global.org.is_some()
            && matches!(
                command,
                Command::Backup { .. } | Command::Attribution { .. }
            ),
        "--offline cannot be combined with --org on `backup` or `attribution`",
    )?;
    Ok(())
}

/// Commands that sync an organization into the saved store, or into an empty one on request.
const fn syncs_into_saved_store(command: &Command) -> bool {
    matches!(
        command,
        Command::Ls { .. }
            | Command::Backup { .. }
            | Command::Attribution { .. }
            | Command::History(_)
            | Command::Provenance(ProvenanceCommand::Export { .. })
            | Command::Seed { .. }
            | Command::RestoreMatrixSecrets { .. }
            | Command::RestoreKeepass { .. }
    )
}

/// Commands that sync an organization and always start from an empty store.
const fn syncs_into_empty_store(command: &Command) -> bool {
    matches!(
        command,
        Command::VerifySeed { .. }
            | Command::SeedSyncRefusals { .. }
            | Command::ExportMatrixSecrets { .. }
            | Command::ExportKeepass { .. }
    )
}

/// Commands that sign in and take no organization.
const fn signs_in_without_org(command: &Command) -> bool {
    matches!(
        command,
        Command::Register { .. }
            | Command::Whoami
            | Command::Orgs
            | Command::Transparency(TransparencyCommand::Audit { .. })
    )
}

const fn takes_org(command: &Command) -> bool {
    syncs_into_saved_store(command) || syncs_into_empty_store(command)
}

/// Commands that sign in with a recovery key, and so can read it from stdin.
const fn is_online(command: &Command) -> bool {
    takes_org(command) || signs_in_without_org(command)
}

const fn moves_secrets(command: &Command) -> bool {
    matches!(
        command,
        Command::RestoreMatrixSecrets { .. }
            | Command::ExportMatrixSecrets { .. }
            | Command::RestoreKeepass { .. }
            | Command::ExportKeepass { .. }
    )
}

fn validate_session_flags(p: &FlagValues, command: &Command) -> Result<(), CliError> {
    refuse_if(
        p.global.ephemeral && !syncs_into_saved_store(command) && !signs_in_without_org(command),
        "--ephemeral is only supported on register, whoami, orgs, ls, backup, attribution, history, provenance export, transparency audit, seed, restore-keepass, and restore-matrix-secrets",
    )?;
    refuse_if(
        p.global.key_stdin && !is_online(command),
        "--key-stdin is only supported on online commands (register, whoami, orgs, ls, backup, attribution, history, provenance export, transparency audit, seed, verify-seed, seed-sync-refusals, restore-keepass, export-keepass, restore-matrix-secrets, export-matrix-secrets)",
    )?;
    refuse_if(
        p.global.org.is_some() && !takes_org(command),
        "--org is only supported on ls, backup, attribution, history, provenance export, seed, verify-seed, seed-sync-refusals, restore-keepass, export-keepass, restore-matrix-secrets, and export-matrix-secrets",
    )?;
    Ok(())
}

fn validate_provenance_and_output_flags(p: &FlagValues, command: &Command) -> Result<(), CliError> {
    refuse_if(
        p.output.is_some()
            && !matches!(
                command,
                Command::Provenance(ProvenanceCommand::Export { .. })
            ),
        "-o / --output is only supported on `provenance export`",
    )?;
    refuse_if(
        p.trust_manifest.is_some()
            && !matches!(
                command,
                Command::Provenance(_)
                    | Command::Transparency(
                        TransparencyCommand::VerifyManifest { .. }
                            | TransparencyCommand::Audit { .. }
                    )
            ),
        "--trust-manifest is only supported on `provenance export`, `provenance verify`, `transparency verify-manifest`, and `transparency audit`",
    )?;
    refuse_if(
        p.has(FLAG_JSON)
            && !matches!(
                command,
                Command::Attribution { .. }
                    | Command::History(_)
                    | Command::Provenance(_)
                    | Command::Transparency(_)
            ),
        "--json is only supported on `attribution`, `history verify`, `provenance`, and `transparency`",
    )?;
    Ok(())
}

fn validate_command_specific_flags(p: &FlagValues, command: &Command) -> Result<(), CliError> {
    validate_seed_and_terms_flags(p, command)?;
    validate_provenance_and_output_flags(p, command)?;
    if p.label.is_some() {
        refuse_if(
            !matches!(command, Command::Login { .. } | Command::Register { .. }),
            "--label is only supported on `login` and `register`",
        )?;
        refuse_if(
            p.global.key_stdin,
            "--label cannot be combined with --key-stdin",
        )?;
    }
    refuse_if(
        p.name.is_some() && !moves_secrets(command),
        "--name is only supported on restore-keepass, export-keepass, restore-matrix-secrets, and export-matrix-secrets",
    )?;
    refuse_if(
        p.key_file.is_some()
            && !matches!(
                command,
                Command::RestoreKeepass { .. } | Command::ExportKeepass { .. }
            ),
        "--key-file is only supported on `restore-keepass` and `export-keepass`",
    )?;
    refuse_if(
        p.has(FLAG_ALL) && !matches!(command, Command::Logout { .. }),
        "--all is only supported on `logout`",
    )?;
    refuse_if(
        p.has(FLAG_NO_BLOBS) && !matches!(command, Command::Backup { .. }),
        "--no-blobs is only supported on `backup`",
    )?;
    refuse_if(
        p.has(FLAG_NO_PASSWORD)
            && !matches!(
                command,
                Command::Backup { .. } | Command::SeedSyncRefusals { .. }
            ),
        "--no-password is only supported on `backup` and `seed-sync-refusals`",
    )?;
    refuse_if(
        p.has(FLAG_INSPECT) && !matches!(command, Command::Restore { .. }),
        "--inspect is only supported on `restore`",
    )?;
    if p.has(FLAG_FORCE) {
        match command {
            Command::Backup { .. }
            | Command::Restore { inspect: false, .. }
            | Command::Provenance(ProvenanceCommand::Export { .. })
            | Command::SeedSyncRefusals { .. } => {}
            Command::Restore { inspect: true, .. } => {
                return Err(CliError::Usage(
                    "--force cannot be combined with `restore --inspect`".to_owned(),
                ));
            }
            _ => {
                return Err(CliError::Usage(
                    "--force is only supported on `backup`, `restore`, `provenance export`, and `seed-sync-refusals`"
                        .to_owned(),
                ));
            }
        }
    }
    Ok(())
}

fn validate_seed_and_terms_flags(p: &FlagValues, command: &Command) -> Result<(), CliError> {
    refuse_if(
        p.has(FLAG_ROSTER) && !matches!(command, Command::Seed { .. }),
        "--roster is only supported on `seed`",
    )?;
    refuse_if(
        p.has(FLAG_SKIP_REMOTE) && !matches!(command, Command::SeedSyncRefusals { .. }),
        "--skip-remote is only supported on `seed-sync-refusals`",
    )?;
    refuse_if(
        p.dataset_dir.is_some()
            && !matches!(command, Command::Seed { .. } | Command::VerifySeed { .. }),
        "--dataset-dir is only supported on `seed` and `verify-seed`",
    )?;
    if p.has(FLAG_ACCEPT_TERMS) {
        if matches!(
            command,
            Command::SeedSyncRefusals {
                skip_remote: true,
                ..
            }
        ) {
            return Err(CliError::Usage(
                "--accept-terms cannot be combined with --skip-remote".to_owned(),
            ));
        }
        let allowed = matches!(
            command,
            Command::Register { .. }
                | Command::Seed { roster: true, .. }
                | Command::SeedSyncRefusals { .. }
        );
        refuse_if(
            !allowed,
            "--accept-terms is only supported on `register`, `seed --roster`, and `seed-sync-refusals`",
        )?;
    }
    Ok(())
}

fn validate_identity_flag(p: &FlagValues, command: &Command) -> Result<(), CliError> {
    let uses_saved_identity = match command {
        // Registering makes the identity that later commands name.
        Command::Register { .. } => false,
        Command::Restore { inspect: false, .. }
        | Command::Fs(_)
        | Command::Transparency(TransparencyCommand::Pins { .. })
        | Command::Logout {
            selector: None,
            all: false,
        } => true,
        _ => is_online(command),
    };
    refuse_if(
        p.global.identity.is_some() && !uses_saved_identity,
        "--identity is not supported with this command or flag combination",
    )
}

/// Refuses the command line with `message` when `refused` holds.
fn refuse_if(refused: bool, message: &str) -> Result<(), CliError> {
    if refused {
        return Err(CliError::Usage(message.to_owned()));
    }
    Ok(())
}
