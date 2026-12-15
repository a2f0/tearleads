#![allow(clippy::unwrap_used, clippy::expect_used)]

//! Regression tests proving the Rust CLI seeds Contacts strictly on the
//! ML-KEM-1024 epoch-1 derived v2 slot (matching web/paired devices) and
//! refuses to seed when the account has no enrolled epoch-1 key (#3959).

use std::fs;

use tearleads_core::identity::derive_identity_key_pairs;
use tearleads_engine::seed::deterministic::{
    derive_contacts_system_slot_v1, derive_contacts_system_slot_v2,
};
use tearleads_engine::sync::crypto::derive_user_encryption_key_pair;
use tearleads_host::targets::TargetName;

use crate::cli_transfer_mock_server::TransferMockServer;
use crate::cli_transfer_tests::make_transfer_env;
use crate::cmd_seed_tests::write_mini_continuity_dataset;
use crate::error::CliError;
use crate::runner::run_cli;
use crate::test_support::{MockIo, TempDirGuard, argv};

#[test]
fn cli_seed_writes_contacts_on_ml_kem_epoch1_v2_slot_matching_paired_devices()
-> Result<(), CliError> {
    let fill = 0x75;
    let server = TransferMockServer::start(fill, TargetName::Development.api_origin().to_owned())?;
    let tmp = TempDirGuard::new("seed-v2-slot")?;
    let data_dir = tmp.path().join("data");
    let dataset_dir = tmp.path().join("mini-genesis");
    fs::create_dir_all(&data_dir)?;
    write_mini_continuity_dataset(&dataset_dir)?;
    let dataset_arg = dataset_dir.to_string_lossy().into_owned();
    let mut env = make_transfer_env(Some(data_dir), &server, fill)?;

    let mut io = MockIo::new();
    run_cli(
        &argv(&[
            "seed",
            "--env",
            "development",
            "--ephemeral",
            "--dataset-dir",
            &dataset_arg,
        ]),
        &mut env,
        &mut io,
    )?;

    let keys = derive_identity_key_pairs(&[fill; 32])?;
    let ep1_secret = [fill.wrapping_add(3); 32];
    let ep1_pair = derive_user_encryption_key_pair(&ep1_secret)?;
    let expected_v2_slot = derive_contacts_system_slot_v2(&ep1_pair.secret_key)?;
    let wrong_raw_seed_v2_slot = derive_contacts_system_slot_v2(&ep1_secret)?;
    let legacy_v1_slot = derive_contacts_system_slot_v1(&keys.signing_secret_key)?;

    let created_slots = server.created_system_slots();
    assert_eq!(created_slots, vec![expected_v2_slot.clone()]);
    assert_ne!(expected_v2_slot, wrong_raw_seed_v2_slot);
    assert_ne!(expected_v2_slot, legacy_v1_slot);

    let mut verify_io = MockIo::new();
    run_cli(
        &argv(&[
            "verify-seed",
            "--env",
            "development",
            "--dataset-dir",
            &dataset_arg,
        ]),
        &mut env,
        &mut verify_io,
    )?;
    assert!(
        verify_io
            .stdout_str()
            .contains("Verified 3 documents, 0 attachments and 0 plaintext bytes."),
        "unexpected verify-seed output: {}",
        verify_io.stdout_str()
    );
    Ok(())
}

#[test]
fn cli_seed_refuses_when_account_has_no_epoch1_device_key() -> Result<(), CliError> {
    let fill = 0x77;
    let server = TransferMockServer::start(fill, TargetName::Development.api_origin().to_owned())?;
    server.set_omit_device_chain(true);
    let tmp = TempDirGuard::new("seed-no-epoch1-key")?;
    let data_dir = tmp.path().join("data");
    let dataset_dir = tmp.path().join("mini-genesis");
    fs::create_dir_all(&data_dir)?;
    write_mini_continuity_dataset(&dataset_dir)?;
    let dataset_arg = dataset_dir.to_string_lossy().into_owned();
    let mut env = make_transfer_env(Some(data_dir), &server, fill)?;

    let mut io = MockIo::new();
    let err = run_cli(
        &argv(&[
            "seed",
            "--env",
            "development",
            "--ephemeral",
            "--dataset-dir",
            &dataset_arg,
        ]),
        &mut env,
        &mut io,
    )
    .expect_err("CLI seed without an enrolled epoch-1 key must fail");

    assert!(
        err.to_string()
            .contains("user device chain has no genesis state")
            || err.to_string().contains("epoch-1"),
        "expected missing device-chain / epoch-1 refusal, got: {err}"
    );
    assert_eq!(
        server.counts().0,
        0,
        "CLI seed without epoch-1 key must create zero containers on the server"
    );
    Ok(())
}
