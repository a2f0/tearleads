#![allow(clippy::unwrap_used, clippy::expect_used)]

//! Regression tests proving the Rust CLI seeds Contacts strictly on the
//! ML-KEM-1024 epoch-1 derived v2 slot (matching web/paired devices), and
//! asserting the device-chain bootstrap precondition creates zero containers
//! when the account has no device chain (#3959).

use tearleads_core::identity::derive_identity_key_pairs;
use tearleads_engine::seed::deterministic::{
    derive_contacts_system_slot_v1, derive_contacts_system_slot_v2,
};
use tearleads_engine::sync::crypto::derive_user_encryption_key_pair;

use crate::cmd_seed_tests::{SeedMockFixture, open_seed_mock_fixture};
use crate::error::CliError;
use crate::runner::run_cli;
use crate::test_support::{MockIo, argv};

#[test]
fn cli_seed_writes_contacts_on_ml_kem_epoch1_v2_slot_matching_paired_devices()
-> Result<(), CliError> {
    let fill = 0x75;
    let SeedMockFixture {
        server,
        tmp: _tmp,
        dataset_arg,
        mut env,
    } = open_seed_mock_fixture("seed-v2-slot", fill)?;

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

    assert_eq!(
        server.created_system_slots(),
        vec![expected_v2_slot.clone()]
    );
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
fn cli_seed_refuses_without_device_chain_before_creating_containers() -> Result<(), CliError> {
    let SeedMockFixture {
        server,
        tmp: _tmp,
        dataset_arg,
        mut env,
    } = open_seed_mock_fixture("seed-no-device-chain", 0x77)?;
    server.set_omit_device_chain(true);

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
    .expect_err("CLI seed without a device chain must fail");
    assert!(
        err.to_string()
            .contains("user device chain has no genesis state"),
        "expected missing device-chain refusal, got: {err}"
    );
    assert_eq!(
        server.counts().0,
        0,
        "CLI seed without a device chain must create zero containers on the server"
    );
    Ok(())
}
