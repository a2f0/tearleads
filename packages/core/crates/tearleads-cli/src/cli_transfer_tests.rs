use std::fs;
#[cfg(unix)]
use std::os::unix::fs::{PermissionsExt, symlink};
use std::path::PathBuf;

use tearleads_host::clock_rng::{NativeClock, NativeRng};
use tearleads_host::identity_index::SavedIdentity;
use tearleads_host::identity_store::RecoveryKeyStore;
use tearleads_host::keychain::MemoryKeychain;
use tearleads_host::targets::TargetName;
use zeroize::Zeroizing;

use crate::args::GlobalOptions;
use crate::cli_transfer_mock_server::TransferMockServer;
use crate::cmd_keepass_export::{KeepassCommandArgs, run_export_keepass_with_kdf};
use crate::error::CliError;
use crate::io_ctx::CliEnv;
use crate::keepass::{
    KeepassCredentials, KeepassCustomField, KeepassOutputEntry, KeepassOutputGroup,
    KeepassWriteOptions, read_keepass_database, write_keepass_database,
};
use crate::keepass_tests::FAST_TEST_KDF;
use crate::online_sync_mock_crypto::{ORG_TEAM, USER_ID};
use crate::runner::run_cli;
use crate::test_support::{LoopbackHttpFactory, MockIo, TempDirGuard, argv, make_identity};
use crate::trace::Tracer;

pub(crate) fn make_transfer_env(
    data_dir: Option<PathBuf>,
    server: &TransferMockServer,
    fill: u8,
) -> Result<CliEnv<MemoryKeychain, LoopbackHttpFactory>, CliError> {
    let id = make_identity(fill)?;
    let key_store = RecoveryKeyStore::new(MemoryKeychain::default());
    let _ = key_store.save_identity(
        TargetName::Development,
        SavedIdentity {
            signing_fingerprint: id.fingerprint,
            user_id: USER_ID.to_owned(),
            label: Some("alice".to_owned()),
        },
        &Zeroizing::new(id.phrase),
    )?;
    Ok(CliEnv {
        key_store,
        http_factory: LoopbackHttpFactory {
            loopback_origin: server.origin.clone(),
            expected_origin: TargetName::Development.api_origin().to_owned(),
        },
        data_dir,
        clock: NativeClock,
        rng: NativeRng,
        trace_by_default: false,
    })
}

#[test]
fn restore_and_export_matrix_secrets_roundtrip_end_to_end() -> Result<(), CliError> {
    let fill = 0x61;
    let server = TransferMockServer::start(fill, TargetName::Development.api_origin().to_owned())?;
    let tmp = TempDirGuard::new("matrix-e2e")?;
    let data_dir = tmp.path().join("data");
    fs::create_dir_all(&data_dir)?;
    let mut env = make_transfer_env(Some(data_dir.clone()), &server, fill)?;

    let src = tmp.path().join("src-secrets");
    fs::create_dir_all(src.join("nested"))?;
    fs::write(
        src.join("app.env"),
        "# db settings\nHOST=localhost\nSECRET='hello world'\n",
    )?;
    fs::write(src.join("cert.pem"), "-----BEGIN CERT-----\nabc\n")?;
    fs::write(src.join("nested/key.der"), [0_u8, 1, 2, 0xFF, 0xFE])?;
    fs::write(src.join(".hidden"), "ignored")?;
    #[cfg(unix)]
    symlink(src.join("app.env"), src.join("link.env"))?;

    let src_s = src.to_string_lossy().into_owned();
    let mut restore_io = MockIo::new();
    run_cli(
        &argv(&[
            "restore-matrix-secrets",
            &src_s,
            "--name",
            "Prod Secrets",
            "--ephemeral",
            "--env",
            "development",
            "--trace",
        ]),
        &mut env,
        &mut restore_io,
    )?;

    let restore_out = restore_io.stdout_str();
    assert!(
        restore_out
            .contains("Restored 1 .env file and 2 passcodes in 2 folders to \"Prod Secrets\""),
        "stdout: {restore_out}"
    );
    assert!(
        restore_out.contains("Left out:") && restore_out.contains("1 hidden entry"),
        "stdout: {restore_out}"
    );
    assert!(
        restore_io
            .stderr
            .iter()
            .any(|l| l.contains("create folders done in")),
        "stderr: {:?}",
        restore_io.stderr
    );
    assert_eq!(server.counts(), (2, 3, 1));
    assert_eq!(fs::read_dir(&data_dir)?.count(), 0);

    // Export back into a fresh directory and verify exact round-trip + ephemeral guarantee.
    let dest = tmp.path().join("exported-secrets");
    let dest_s = dest.to_string_lossy().into_owned();
    let mut export_io = MockIo::new();
    run_cli(
        &argv(&[
            "export-matrix-secrets",
            &dest_s,
            "--name",
            "Prod Secrets",
            "--env",
            "development",
        ]),
        &mut env,
        &mut export_io,
    )?;

    let export_out = export_io.stdout_str();
    assert!(
        export_out
            .contains("Exported 1 .env file and 2 other files in 2 folders from \"Prod Secrets\""),
        "stdout: {export_out}"
    );
    assert_eq!(
        fs::read_to_string(dest.join("app.env"))?,
        "HOST=localhost\nSECRET='hello world'\n"
    );
    assert_eq!(
        fs::read_to_string(dest.join("cert.pem"))?,
        "-----BEGIN CERT-----\nabc\n"
    );
    assert_eq!(
        fs::read(dest.join("nested/key.der"))?,
        vec![0_u8, 1, 2, 0xFF, 0xFE]
    );
    #[cfg(unix)]
    {
        assert_eq!(fs::metadata(&dest)?.permissions().mode() & 0o777, 0o700);
        assert_eq!(
            fs::metadata(dest.join("app.env"))?.permissions().mode() & 0o777,
            0o600
        );
    }
    assert_eq!(server.counts(), (2, 3, 2));
    assert_eq!(fs::read_dir(&data_dir)?.count(), 0);
    assert_matrix_secrets_guards(&mut env, &server, &src_s, &dest_s);
    Ok(())
}

fn assert_matrix_secrets_guards(
    env: &mut CliEnv<MemoryKeychain, LoopbackHttpFactory>,
    server: &TransferMockServer,
    src_s: &str,
    dest_s: &str,
) {
    let mut again_io = MockIo::new();
    let again_err = run_cli(
        &argv(&[
            "export-matrix-secrets",
            dest_s,
            "--name",
            "Prod Secrets",
            "--env",
            "development",
        ]),
        env,
        &mut again_io,
    );
    assert!(again_err.is_err());
    assert_eq!(server.counts().2, 2);

    let mut team_io = MockIo::new();
    let team_err = run_cli(
        &argv(&[
            "restore-matrix-secrets",
            src_s,
            "--org",
            ORG_TEAM,
            "--ephemeral",
            "--env",
            "development",
        ]),
        env,
        &mut team_io,
    );
    assert!(
        team_err
            .as_ref()
            .err()
            .is_some_and(|e| e.to_string().contains("personal organization")),
        "got: {team_err:?}"
    );
}

fn sample_keepass_upload_tree() -> KeepassOutputGroup {
    KeepassOutputGroup {
        id: None,
        name: "My Vault".to_owned(),
        entries: vec![KeepassOutputEntry {
            id: None,
            title: "Root Login".to_owned(),
            username: "root@example.com".to_owned(),
            password: "root-password-1".to_owned(),
            url: "https://root.example".to_owned(),
            notes: "primary note".to_owned(),
            tags: vec!["core".to_owned()],
            expires_at: Some("2028-03-15T00:00:00.000Z".to_owned()),
            created_at: Some("2026-04-01T12:00:00.000Z".to_owned()),
            custom_fields: vec![
                KeepassCustomField {
                    name: "otp".to_owned(),
                    value: "otpauth://totp/Root:alice?secret=JBSWY3DPEHPK3PXP".to_owned(),
                    protected: true,
                },
                KeepassCustomField {
                    name: "Recovery PIN".to_owned(),
                    value: "8844".to_owned(),
                    protected: true,
                },
            ],
        }],
        groups: vec![KeepassOutputGroup {
            id: None,
            name: "Ops".to_owned(),
            entries: vec![KeepassOutputEntry {
                id: None,
                title: "SSH Bastion".to_owned(),
                username: "ops".to_owned(),
                password: "bastion-secret".to_owned(),
                url: "ssh://bastion.example".to_owned(),
                notes: String::new(),
                tags: Vec::new(),
                expires_at: None,
                created_at: None,
                custom_fields: Vec::new(),
            }],
            groups: Vec::new(),
        }],
    }
}

fn assert_keepass_pre_auth_guards(
    env: &mut CliEnv<MemoryKeychain, LoopbackHttpFactory>,
    server: &TransferMockServer,
    in_s: &str,
    kf_s: &str,
    out_s: &str,
) {
    let mut wrong_io = MockIo::with_secret("wrong-pass");
    assert!(
        run_cli(
            &argv(&[
                "restore-keepass",
                in_s,
                "--key-file",
                kf_s,
                "--ephemeral",
                "--env",
                "development",
            ]),
            env,
            &mut wrong_io,
        )
        .is_err()
    );
    assert_eq!(server.counts(), (0, 0, 0));

    let mut piped_io = MockIo::new();
    assert!(
        run_cli(
            &argv(&["restore-keepass", in_s, "--key-stdin"]),
            env,
            &mut piped_io
        )
        .err()
        .is_some_and(|e| e.to_string().contains("needs a terminal"))
    );
    assert!(
        run_cli(
            &argv(&["export-keepass", out_s, "--key-stdin"]),
            env,
            &mut piped_io
        )
        .err()
        .is_some_and(|e| e.to_string().contains("needs a terminal"))
    );

    let mut mismatch_io = MockIo::new();
    mismatch_io.is_tty = true;
    mismatch_io.secrets.push_back("first-pw".to_owned());
    mismatch_io.secrets.push_back("second-pw".to_owned());
    assert!(
        run_cli(
            &argv(&["export-keepass", out_s, "--env", "development"]),
            env,
            &mut mismatch_io,
        )
        .err()
        .is_some_and(|e| e.to_string().contains("do not match"))
    );
    assert_eq!(server.counts(), (0, 0, 0));
}

#[test]
fn restore_and_export_keepass_roundtrip_and_guards_end_to_end() -> Result<(), CliError> {
    let fill = 0x62;
    let server = TransferMockServer::start(fill, TargetName::Development.api_origin().to_owned())?;
    let tmp = TempDirGuard::new("keepass-e2e")?;
    let data_dir = tmp.path().join("data");
    fs::create_dir_all(&data_dir)?;
    let mut env = make_transfer_env(Some(data_dir.clone()), &server, fill)?;

    let kf_path = tmp.path().join("vault.key");
    let kf_bytes = [0x5A_u8; 32];
    fs::write(&kf_path, kf_bytes)?;
    let in_kdbx = tmp.path().join("source.kdbx");
    let in_bytes = write_keepass_database(
        &sample_keepass_upload_tree(),
        &KeepassWriteOptions {
            name: "My Vault",
            password: Some("vault-pass-1"),
            key_file: Some(&kf_bytes),
            now_iso: "2026-04-01T12:00:00.000Z",
            kdf: FAST_TEST_KDF,
        },
    )
    .map_err(|e| CliError::Runtime(e.to_string()))?;
    fs::write(&in_kdbx, in_bytes)?;

    let in_s = in_kdbx.to_string_lossy().into_owned();
    let kf_s = kf_path.to_string_lossy().into_owned();
    let out_kdbx = tmp.path().join("exported.kdbx");
    let out_s = out_kdbx.to_string_lossy().into_owned();
    assert_keepass_pre_auth_guards(&mut env, &server, &in_s, &kf_s, &out_s);

    let mut restore_io = MockIo::with_secret("vault-pass-1");
    run_cli(
        &argv(&[
            "restore-keepass",
            &in_s,
            "--key-file",
            &kf_s,
            "--name",
            "Team Vault",
            "--ephemeral",
            "--env",
            "development",
        ]),
        &mut env,
        &mut restore_io,
    )?;
    assert!(
        restore_io
            .stdout_str()
            .contains("Restored 2 passcodes in 2 folders to \"Team Vault\"")
    );
    assert_eq!(server.counts(), (2, 2, 1));

    let mut export_io = MockIo::new();
    export_io.is_tty = true;
    export_io.secrets.push_back("new-export-pw".to_owned());
    export_io.secrets.push_back("new-export-pw".to_owned());
    let global = GlobalOptions {
        target: TargetName::Development,
        identity: None,
        org: None,
        key_stdin: false,
        api_url: None,
        ephemeral: false,
        trace: false,
    };
    run_export_keepass_with_kdf(
        &mut env,
        &global,
        &KeepassCommandArgs {
            file: &out_kdbx,
            folder_name_override: Some("Team Vault"),
            key_file_path: Some(&kf_path),
        },
        FAST_TEST_KDF,
        &Tracer::disabled(),
        &mut export_io,
    )?;
    assert!(
        export_io
            .stdout_str()
            .contains("Exported 2 passcodes in 2 folders from \"Team Vault\"")
    );
    assert_eq!(server.counts(), (2, 2, 2));
    assert_eq!(fs::read_dir(&data_dir)?.count(), 0);
    #[cfg(unix)]
    assert_eq!(fs::metadata(&out_kdbx)?.permissions().mode() & 0o777, 0o600);

    verify_exported_keepass_file(&out_kdbx, &kf_bytes)?;
    let mut exist_io = MockIo::with_secret("pw");
    assert!(
        run_cli(
            &argv(&["export-keepass", &out_s, "--env", "development"]),
            &mut env,
            &mut exist_io,
        )
        .is_err()
    );
    assert_eq!(server.counts().2, 2);
    Ok(())
}

fn verify_exported_keepass_file(
    out_kdbx: &std::path::Path,
    kf_bytes: &[u8],
) -> Result<(), CliError> {
    let exported_bytes = fs::read(out_kdbx)?;
    let reopened = read_keepass_database(
        &exported_bytes,
        &KeepassCredentials {
            password: Some("new-export-pw"),
            key_file: Some(kf_bytes),
        },
    )
    .map_err(|e| CliError::Runtime(e.to_string()))?;
    assert_eq!(reopened.name, "Team Vault");
    let root_entry = reopened
        .root
        .entries
        .first()
        .ok_or_else(|| CliError::Runtime("missing root entry".to_owned()))?;
    assert_eq!(root_entry.title, "Root Login");
    assert_eq!(root_entry.username, "root@example.com");
    assert_eq!(root_entry.password, "root-password-1");
    assert_eq!(root_entry.url, "https://root.example");
    assert_eq!(root_entry.notes, "primary note");
    assert_eq!(root_entry.tags, vec!["core".to_owned()]);
    assert_eq!(
        root_entry.expires_at.as_deref(),
        Some("2028-03-15T23:59:59.000Z")
    );
    assert!(
        root_entry
            .custom_fields
            .iter()
            .any(|f| f.name == "otp" && f.value.contains("JBSWY3DPEHPK3PXP") && f.protected)
    );
    assert!(
        root_entry
            .custom_fields
            .iter()
            .any(|f| f.name == "Recovery PIN" && f.value == "8844" && f.protected)
    );
    let ops = reopened
        .root
        .groups
        .first()
        .ok_or_else(|| CliError::Runtime("missing Ops group".to_owned()))?;
    assert_eq!(ops.name, "Ops");
    assert_eq!(
        ops.entries
            .first()
            .map(|e| (e.title.as_str(), e.password.as_str())),
        Some(("SSH Bastion", "bastion-secret"))
    );
    Ok(())
}
