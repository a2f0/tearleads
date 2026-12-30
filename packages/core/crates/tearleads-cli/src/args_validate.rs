//! Flag-scoping and global flag combination validation for [`crate::args`].

use crate::args::{
    Command, FLAG_ACCEPT_TERMS, FLAG_ALL, FLAG_ENV_SET, FLAG_FORCE, FLAG_INSPECT, FLAG_JSON,
    FLAG_NO_BLOBS, FLAG_NO_PASSWORD, FLAG_OFFLINE, FLAG_ROSTER, FLAG_SKIP_REMOTE, FlagValues,
    ProvenanceCommand, TransparencyCommand,
};
use crate::error::CliError;

pub(crate) fn validate_global_combinations(p: &FlagValues) -> Result<(), CliError> {
    if p.global.api_url.is_some() && p.has(FLAG_ENV_SET) {
        return Err(CliError::Usage(
            "--api-url cannot be combined with --env".to_owned(),
        ));
    }
    if p.global.api_url.is_some() && !p.global.key_stdin {
        return Err(CliError::Usage(
            "--api-url requires --key-stdin so saved target keys are never sent to another origin"
                .to_owned(),
        ));
    }
    if p.global.key_stdin && p.global.identity.is_some() {
        return Err(CliError::Usage(
            "--key-stdin cannot be combined with --identity".to_owned(),
        ));
    }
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
    if !matches!(
        command,
        Command::Backup { .. } | Command::Ls { .. } | Command::Attribution { .. }
    ) {
        return Err(CliError::Usage(
            "--offline is only supported on `backup`, `ls`, and `attribution`".to_owned(),
        ));
    }
    if p.global.ephemeral {
        return Err(CliError::Usage(
            "--offline cannot be combined with --ephemeral".to_owned(),
        ));
    }
    if p.global.key_stdin {
        return Err(CliError::Usage(
            "--offline cannot be combined with --key-stdin".to_owned(),
        ));
    }
    if p.global.api_url.is_some() {
        return Err(CliError::Usage(
            "--offline cannot be combined with --api-url".to_owned(),
        ));
    }
    if p.global.org.is_some()
        && matches!(
            command,
            Command::Backup { .. } | Command::Attribution { .. }
        )
    {
        return Err(CliError::Usage(
            "--offline cannot be combined with --org on `backup` or `attribution`".to_owned(),
        ));
    }
    Ok(())
}

fn validate_session_flags(p: &FlagValues, command: &Command) -> Result<(), CliError> {
    if p.global.ephemeral
        && !matches!(
            command,
            Command::Register { .. }
                | Command::Whoami
                | Command::Orgs
                | Command::Ls { .. }
                | Command::Backup { .. }
                | Command::Attribution { .. }
                | Command::History(_)
                | Command::Provenance(ProvenanceCommand::Export { .. })
                | Command::Transparency(TransparencyCommand::Audit { .. })
                | Command::Seed { .. }
                | Command::RestoreMatrixSecrets { .. }
                | Command::RestoreKeepass { .. }
        )
    {
        return Err(CliError::Usage(
            "--ephemeral is only supported on register, whoami, orgs, ls, backup, attribution, history, provenance export, transparency audit, seed, restore-keepass, and restore-matrix-secrets"
                .to_owned(),
        ));
    }
    if p.global.key_stdin
        && !matches!(
            command,
            Command::Register { .. }
                | Command::Whoami
                | Command::Orgs
                | Command::Ls { .. }
                | Command::Backup { .. }
                | Command::Attribution { .. }
                | Command::History(_)
                | Command::Provenance(ProvenanceCommand::Export { .. })
                | Command::Transparency(TransparencyCommand::Audit { .. })
                | Command::Seed { .. }
                | Command::VerifySeed { .. }
                | Command::SeedSyncRefusals { .. }
                | Command::RestoreMatrixSecrets { .. }
                | Command::ExportMatrixSecrets { .. }
                | Command::RestoreKeepass { .. }
                | Command::ExportKeepass { .. }
        )
    {
        return Err(CliError::Usage(
            "--key-stdin is only supported on online commands (register, whoami, orgs, ls, backup, attribution, history, provenance export, transparency audit, seed, verify-seed, seed-sync-refusals, restore-keepass, export-keepass, restore-matrix-secrets, export-matrix-secrets)"
                .to_owned(),
        ));
    }
    if p.global.org.is_some()
        && !matches!(
            command,
            Command::Ls { .. }
                | Command::Backup { .. }
                | Command::Attribution { .. }
                | Command::History(_)
                | Command::Provenance(ProvenanceCommand::Export { .. })
                | Command::Seed { .. }
                | Command::VerifySeed { .. }
                | Command::SeedSyncRefusals { .. }
                | Command::RestoreMatrixSecrets { .. }
                | Command::ExportMatrixSecrets { .. }
                | Command::RestoreKeepass { .. }
                | Command::ExportKeepass { .. }
        )
    {
        return Err(CliError::Usage(
            "--org is only supported on ls, backup, attribution, history, provenance export, seed, verify-seed, seed-sync-refusals, restore-keepass, export-keepass, restore-matrix-secrets, and export-matrix-secrets"
                .to_owned(),
        ));
    }
    Ok(())
}

fn validate_provenance_and_output_flags(p: &FlagValues, command: &Command) -> Result<(), CliError> {
    if p.output.is_some()
        && !matches!(
            command,
            Command::Provenance(ProvenanceCommand::Export { .. })
        )
    {
        return Err(CliError::Usage(
            "-o / --output is only supported on `provenance export`".to_owned(),
        ));
    }
    if p.trust_manifest.is_some()
        && !matches!(
            command,
            Command::Provenance(_)
                | Command::Transparency(
                    TransparencyCommand::VerifyManifest { .. } | TransparencyCommand::Audit { .. }
                )
        )
    {
        return Err(CliError::Usage(
            "--trust-manifest is only supported on `provenance export`, `provenance verify`, `transparency verify-manifest`, and `transparency audit`"
                .to_owned(),
        ));
    }
    if p.has(FLAG_JSON)
        && !matches!(
            command,
            Command::Attribution { .. }
                | Command::History(_)
                | Command::Provenance(_)
                | Command::Transparency(_)
        )
    {
        return Err(CliError::Usage(
            "--json is only supported on `attribution`, `history verify`, `provenance`, and `transparency`"
                .to_owned(),
        ));
    }
    Ok(())
}

fn validate_command_specific_flags(p: &FlagValues, command: &Command) -> Result<(), CliError> {
    validate_seed_and_terms_flags(p, command)?;
    validate_provenance_and_output_flags(p, command)?;
    if p.label.is_some() {
        if !matches!(command, Command::Login { .. } | Command::Register { .. }) {
            return Err(CliError::Usage(
                "--label is only supported on `login` and `register`".to_owned(),
            ));
        }
        if p.global.key_stdin {
            return Err(CliError::Usage(
                "--label cannot be combined with --key-stdin".to_owned(),
            ));
        }
    }
    if p.name.is_some()
        && !matches!(
            command,
            Command::RestoreMatrixSecrets { .. }
                | Command::ExportMatrixSecrets { .. }
                | Command::RestoreKeepass { .. }
                | Command::ExportKeepass { .. }
        )
    {
        return Err(CliError::Usage(
            "--name is only supported on restore-keepass, export-keepass, restore-matrix-secrets, and export-matrix-secrets"
                .to_owned(),
        ));
    }
    if p.key_file.is_some()
        && !matches!(
            command,
            Command::RestoreKeepass { .. } | Command::ExportKeepass { .. }
        )
    {
        return Err(CliError::Usage(
            "--key-file is only supported on `restore-keepass` and `export-keepass`".to_owned(),
        ));
    }
    if p.has(FLAG_ALL) && !matches!(command, Command::Logout { .. }) {
        return Err(CliError::Usage(
            "--all is only supported on `logout`".to_owned(),
        ));
    }
    if p.has(FLAG_NO_BLOBS) && !matches!(command, Command::Backup { .. }) {
        return Err(CliError::Usage(
            "--no-blobs is only supported on `backup`".to_owned(),
        ));
    }
    if p.has(FLAG_NO_PASSWORD)
        && !matches!(
            command,
            Command::Backup { .. } | Command::SeedSyncRefusals { .. }
        )
    {
        return Err(CliError::Usage(
            "--no-password is only supported on `backup` and `seed-sync-refusals`".to_owned(),
        ));
    }
    if p.has(FLAG_INSPECT) && !matches!(command, Command::Restore { .. }) {
        return Err(CliError::Usage(
            "--inspect is only supported on `restore`".to_owned(),
        ));
    }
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
    if p.has(FLAG_ROSTER) && !matches!(command, Command::Seed { .. }) {
        return Err(CliError::Usage(
            "--roster is only supported on `seed`".to_owned(),
        ));
    }
    if p.has(FLAG_SKIP_REMOTE) && !matches!(command, Command::SeedSyncRefusals { .. }) {
        return Err(CliError::Usage(
            "--skip-remote is only supported on `seed-sync-refusals`".to_owned(),
        ));
    }
    if p.dataset_dir.is_some()
        && !matches!(command, Command::Seed { .. } | Command::VerifySeed { .. })
    {
        return Err(CliError::Usage(
            "--dataset-dir is only supported on `seed` and `verify-seed`".to_owned(),
        ));
    }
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
        if !allowed {
            return Err(CliError::Usage(
                "--accept-terms is only supported on `register`, `seed --roster`, and `seed-sync-refusals`"
                    .to_owned(),
            ));
        }
    }
    Ok(())
}

fn validate_identity_flag(p: &FlagValues, command: &Command) -> Result<(), CliError> {
    if p.global.identity.is_some() {
        match command {
            Command::Whoami
            | Command::Orgs
            | Command::Ls { .. }
            | Command::Backup { .. }
            | Command::Restore { inspect: false, .. }
            | Command::Seed { .. }
            | Command::VerifySeed { .. }
            | Command::SeedSyncRefusals { .. }
            | Command::RestoreMatrixSecrets { .. }
            | Command::ExportMatrixSecrets { .. }
            | Command::RestoreKeepass { .. }
            | Command::ExportKeepass { .. }
            | Command::Fs(_)
            | Command::Attribution { .. }
            | Command::History(_)
            | Command::Provenance(ProvenanceCommand::Export { .. })
            | Command::Transparency(
                TransparencyCommand::Pins { .. } | TransparencyCommand::Audit { .. },
            )
            | Command::Logout {
                selector: None,
                all: false,
            } => {}
            _ => {
                return Err(CliError::Usage(
                    "--identity is not supported with this command or flag combination".to_owned(),
                ));
            }
        }
    }
    Ok(())
}
