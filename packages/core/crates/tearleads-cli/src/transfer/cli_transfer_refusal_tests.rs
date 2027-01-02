//! What a restore or an export does when it cannot finish, or finds the name taken.

use tearleads_host::clock_rng::NativeClock;
use tearleads_host::keychain::MemoryKeychain;
use tearleads_host::targets::TargetName;

use crate::cli_transfer_edge_tests::write_nested_secrets;
use crate::cli_transfer_tests::TransferBench;
use crate::cmd_seed_v9_tests::seed_server_doc;
use crate::error::CliError;
use crate::online_sync_mock_crypto::ORG_TEAM;
use crate::sync_transfer_restore::name_or;
use crate::test_support::{MockIo, make_identity};

const RESTORE: [&str; 2] = ["restore-matrix-secrets", "--ephemeral"];

/// The id of the folder in the restored folder.
fn nested_folder(bench: &TransferBench) -> Result<String, CliError> {
    let st = bench.server.lock()?;
    let below = |parent: &str| {
        st.containers
            .values()
            .find(|folder| folder.parent_id.as_deref() == Some(parent))
            .map(|folder| folder.id.clone())
            .ok_or_else(|| CliError::Runtime(format!("no folder in {parent}")))
    };
    below(&below("ctr-root")?)
}

#[test]
fn an_export_names_what_it_cannot_write_and_writes_nothing() -> Result<(), CliError> {
    let mut bench = TransferBench::start(0x69, "transfer-unwritable")?;
    let src = write_nested_secrets(&bench)?;
    bench.run(
        &mut MockIo::new(),
        &[&RESTORE[..], &[&src, "--name", "Vault"]].concat(),
    )?;
    let nested = nested_folder(&bench)?;
    for (id, kind, fields, seed) in [
        (
            "55555555-5555-4555-8555-000000000041",
            "env_file",
            &[][..],
            0x41,
        ),
        (
            "55555555-5555-4555-8555-000000000042",
            "passcode",
            &[("title", "Old card"), ("expirationDate", "2026-02-30")],
            0x42,
        ),
    ] {
        seed_server_doc(&bench.server, &nested, id, kind, fields, seed, id)?;
    }

    let secrets = bench.tmp.path().join("out");
    let secrets_s = secrets.to_string_lossy().into_owned();
    let mut io = MockIo::new();
    let err = bench
        .run(
            &mut io,
            &["export-matrix-secrets", &secrets_s, "--name", "Vault"],
        )
        .err();
    assert_eq!(
        err.map(|err| err.to_string()),
        Some(format!(
            "Nothing was written to {secrets_s}: fix 1 document in the app, then run the export again."
        ))
    );
    assert_eq!(
        io.stderr,
        ["Cannot write nested/(no name): the .env file has no file name."]
    );
    assert!(!secrets.exists());

    let database = bench.tmp.path().join("out.kdbx");
    let database_s = database.to_string_lossy().into_owned();
    let mut io = MockIo::with_secret("export-pw");
    let err = bench
        .run(&mut io, &["export-keepass", &database_s, "--name", "Vault"])
        .err();
    assert_eq!(
        err.map(|err| err.to_string()),
        Some(format!(
            "Nothing was written to {database_s}: fix 1 passcode in the app, then run the export again."
        ))
    );
    assert_eq!(
        io.stderr,
        ["Cannot write nested/Old card: its expiry date is not a YYYY-MM-DD date."]
    );
    assert!(!database.exists());
    Ok(())
}

#[test]
fn a_second_restore_takes_a_free_name_and_a_failed_one_says_what_is_left() -> Result<(), CliError> {
    let mut bench = TransferBench::start(0x6A, "transfer-again")?;
    let src = write_nested_secrets(&bench)?;
    let restore = [&RESTORE[..], &[&src, "--name", "Vault"]].concat();
    let started = NativeClock.now_iso();
    let mut restored = String::new();
    for expected in ["Vault", "Vault (2)"] {
        let mut io = MockIo::new();
        bench.run(&mut io, &restore)?;
        restored = io.stdout_str();
        assert!(
            restored.contains(&format!("in 2 folders to \"{expected}\" (")),
            "stdout: {restored}"
        );
    }

    // Every new folder is signed with the time of its restore.
    let signed_at: Vec<String> = bench
        .server
        .lock()?
        .containers
        .values()
        .filter(|folder| folder.parent_id.is_some())
        .filter_map(|folder| folder.bundle.pointer("/event/event/signedAt")?.as_str())
        .map(str::to_owned)
        .collect();
    assert_eq!(signed_at.len(), 4);
    assert!(signed_at.iter().all(|at| *at >= started), "{signed_at:?}");

    // The export names the folder with the same id as the restore did.
    let id = restored
        .split_once("\"Vault (2)\" (")
        .and_then(|(_, rest)| rest.split_once(')'))
        .map_or("", |(id, _)| id);
    assert!(!id.is_empty(), "stdout: {restored}");
    let dest = bench.tmp.path().join("out").to_string_lossy().into_owned();
    let mut io = MockIo::new();
    bench.run(
        &mut io,
        &["export-matrix-secrets", &dest, "--name", "Vault (2)"],
    )?;
    assert!(
        io.stdout_str()
            .contains(&format!("from \"Vault (2)\" ({id}) on development")),
        "stdout: {}",
        io.stdout_str()
    );

    bench.server.lock()?.refuse_documents = true;
    let err = bench
        .run(&mut MockIo::new(), &restore)
        .err()
        .map_or_else(String::new, |err| err.to_string());
    assert!(
        err.ends_with(
            "Delete the folder \"Vault (3)\" if it was created, then run the command again."
        ),
        "error: {err}"
    );
    Ok(())
}

#[test]
fn a_transfer_refuses_another_organization_and_another_user() -> Result<(), CliError> {
    let mut bench = TransferBench::start(0x6B, "transfer-other")?;
    let src = write_nested_secrets(&bench)?;
    let dest = bench.tmp.path().join("out").to_string_lossy().into_owned();
    for (command, path) in [
        ("restore-matrix-secrets", &src),
        ("export-matrix-secrets", &dest),
    ] {
        let err = bench
            .run(&mut MockIo::new(), &[command, path, "--org", ORG_TEAM])
            .err();
        assert_eq!(
            err.map(|err| err.to_string()),
            Some(format!(
                "{command} requires the signed-in account's personal organization."
            ))
        );
    }

    // The server signs this key in as another user than the one saved with it.
    let keys = tearleads_host::identity_store::RecoveryKeyStore::new(MemoryKeychain::default());
    make_identity(0x6B)?.save_in(&keys, TargetName::Development, "user-other", "other")?;
    bench.env.key_store = keys;
    let before = bench.server.counts();
    let err = bench
        .run(
            &mut MockIo::new(),
            &[&RESTORE[..], &[&src, "--name", "Vault"]].concat(),
        )
        .err()
        .map_or_else(String::new, |err| err.to_string());
    assert!(err.contains("user-other"), "error: {err}");
    let after = bench.server.counts();
    assert_eq!((after.0, after.1), (before.0, before.1));
    Ok(())
}

#[test]
fn a_restored_folder_without_a_name_gets_one() {
    assert_eq!(name_or(" Ops\t", "Untitled folder"), "Ops");
    for blank in ["", " \t"] {
        assert_eq!(name_or(blank, "Untitled folder"), "Untitled folder");
    }
}
