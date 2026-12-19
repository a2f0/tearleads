use std::sync::Arc;

use serde_json::Value;
use tearleads_engine::auth::derive_system_container_id;
use tearleads_engine::auth::register::LEGAL_TERMS_VERSION;
use tearleads_engine::seed::deterministic::derive_organization_trash_system_slot;
use tearleads_host::identity_index::SavedIdentity;
use tearleads_host::targets::TargetName;
use zeroize::Zeroizing;

use crate::args::{Command, parse_cli_args};
use crate::cmd_register::{
    LEGAL_TERMS_REQUIRED_MESSAGE, PRIVACY_POLICY_URL, TERMS_OF_SERVICE_URL, cli_device_descriptor,
};
use crate::cmd_register_mock_server::{
    ProbeFault, RegisterServerMode, RegisteredAccountRecord, assert_usage_err, lock_state,
    make_register_env, make_unavailable_keychain_env, req_field,
};
use crate::error::CliError;
use crate::io_ctx::short_fingerprint;
use crate::runner::run_cli;
use crate::test_support::{MockIo, TempDirGuard, argv, make_identity};

#[test]
fn parses_and_validates_register_cli_flags() -> Result<(), CliError> {
    let reg = parse_cli_args(&argv(&[
        "register",
        "--label",
        "personal",
        "--accept-terms",
        "--env",
        "staging",
    ]))?;
    assert_eq!(reg.global.target, TargetName::Staging);
    assert_eq!(
        reg.command,
        Command::Register {
            label: Some("personal".to_owned()),
            accept_terms: true,
        }
    );

    let reg_stdin = parse_cli_args(&argv(&[
        "register",
        "--key-stdin",
        "--accept-terms",
        "--api-url",
        "http://127.0.0.1:4123/",
        "--ephemeral",
        "--trace",
    ]))?;
    assert!(reg_stdin.global.key_stdin && reg_stdin.global.ephemeral && reg_stdin.global.trace);
    assert_eq!(
        reg_stdin.global.api_url.as_deref(),
        Some("http://127.0.0.1:4123")
    );
    assert_eq!(
        reg_stdin.command,
        Command::Register {
            label: None,
            accept_terms: true,
        }
    );

    assert_usage_err(
        &["--version", "--accept-terms"],
        "--version cannot be combined",
    );
    assert_usage_err(
        &["register", "--key-stdin", "--label", "work"],
        "--label cannot be combined with --key-stdin",
    );
    assert_usage_err(
        &["register", "--api-url", "http://127.0.0.1:4123"],
        "requires --key-stdin",
    );
    assert_usage_err(
        &["register", "--identity", "work"],
        "--identity is not supported",
    );
    assert_usage_err(&["register", "extra"], "register accepts at most 0");
    assert_usage_err(
        &["whoami", "--accept-terms"],
        "--accept-terms is only supported",
    );
    assert_usage_err(
        &["login", "--accept-terms"],
        "--accept-terms is only supported",
    );
    Ok(())
}

#[test]
fn fresh_tty_registration_provisions_trash_verifies_signin_and_saves_keychain()
-> Result<(), CliError> {
    let alice = make_identity(0x41)?;
    let tmp = TempDirGuard::new("register-fresh")?;
    let (mut env, state) = make_register_env(
        TargetName::Development.api_origin(),
        Some(tmp.path().to_path_buf()),
    );

    let mut io = MockIo::with_secret(&alice.phrase);
    io.is_tty = true;
    io.lines.push_back(" YES ".to_owned());

    run_cli(
        &argv(&["register", "--env", "development", "--label", "personal"]),
        &mut env,
        &mut io,
    )?;

    assert_eq!(io.prompts, vec!["Type yes to agree: ".to_owned()]);
    assert_eq!(
        io.stderr,
        vec![
            format!(
                "Creating an account means agreeing to the Tearleads Privacy Policy and Terms of Service (effective {LEGAL_TERMS_VERSION}):"
            ),
            format!("  {PRIVACY_POLICY_URL}"),
            format!("  {TERMS_OF_SERVICE_URL}"),
        ]
    );

    let st = lock_state(&state)?;
    assert_eq!(
        (st.challenge_calls, st.register_calls, st.logout_calls),
        (2, 1, 1)
    );
    let body = st
        .captured_register_body
        .as_ref()
        .ok_or_else(|| CliError::Runtime("missing captured register body".to_owned()))?;
    let user_id = req_field(body, "userId")?.to_owned();
    let org_id = req_field(body, "organizationId")?;
    let root_id = req_field(body, "rootContainerId")?;
    assert_eq!(
        req_field(body, "acceptedLegalTermsVersion")?,
        LEGAL_TERMS_VERSION
    );

    let expected_trash_slot = derive_organization_trash_system_slot(org_id);
    let expected_trash_cid = derive_system_container_id(root_id, &expected_trash_slot);
    let sys_containers = body
        .get("initialSystemContainers")
        .and_then(Value::as_array)
        .ok_or_else(|| CliError::Runtime("missing initialSystemContainers".to_owned()))?;
    assert_eq!(sys_containers.len(), 1);
    let trash = sys_containers
        .first()
        .ok_or_else(|| CliError::Runtime("missing trash entry".to_owned()))?;
    // Emptying the Trash goes by the signed slot, not by the listed one.
    let expected = Some(expected_trash_slot.as_str());
    let listed = trash.get("systemSlot").and_then(Value::as_str);
    let signed = trash.pointer("/container/body/systemSlot");
    assert_eq!(listed, expected);
    assert_eq!(signed.and_then(Value::as_str), expected);
    assert_eq!(
        trash
            .pointer("/container/event/objectId")
            .and_then(Value::as_str),
        Some(expected_trash_cid.as_str())
    );
    assert_eq!(
        trash
            .pointer("/container/body/parentContainerId")
            .and_then(Value::as_str),
        Some(root_id)
    );
    assert_eq!(cli_device_descriptor().platform.as_str(), "cli");
    let sealed_desc = body
        .pointer("/initialUserDeviceState/link/state/devices/0/encryptedDescriptor")
        .and_then(Value::as_str);
    assert!(sealed_desc.is_some_and(|s| !s.is_empty()));
    drop(st);

    let out = io.stdout_str();
    let lines: Vec<&str> = out.lines().collect();
    assert_eq!(lines.len(), 2);
    assert_eq!(
        lines.first().copied(),
        Some(format!("Registered {user_id} on development.").as_str())
    );
    assert!(lines.get(1).is_some_and(|l| {
        l.contains(&short_fingerprint(&alice.fingerprint))
            && l.contains("(personal)")
            && l.contains(&user_id)
    }));

    let saved = env
        .key_store
        .resolve_identity(TargetName::Development, Some("personal"))?;
    assert_eq!(saved.user_id, user_id);
    assert_eq!(saved.signing_fingerprint, alice.fingerprint);
    assert_eq!(
        env.key_store
            .read_recovery_key(TargetName::Development, &alice.fingerprint)?
            .as_deref()
            .map(String::as_str),
        Some(alice.phrase.as_str())
    );
    assert_eq!(std::fs::read_dir(tmp.path())?.count(), 0);
    Ok(())
}

#[test]
fn already_registered_short_circuits_without_terms_or_duplicate_register() -> Result<(), CliError> {
    let alice = make_identity(0x42)?;
    let existing_record = RegisteredAccountRecord {
        user_id: "11111111-1111-4111-8111-111111111111".to_owned(),
        organization_id: "22222222-2222-4222-8222-222222222222".to_owned(),
        root_container_id: "33333333-3333-4333-8333-333333333333".to_owned(),
        signing_public_key: alice.public_key.clone(),
    };
    let (mut env, state) = make_register_env(TargetName::Development.api_origin(), None);
    lock_state(&state)?
        .accounts
        .insert(alice.fingerprint.clone(), existing_record.clone());

    // Non-TTY without --accept-terms succeeds because no new account is created.
    let mut io = MockIo::with_secret(&alice.phrase);
    run_cli(
        &argv(&["register", "--env", "development", "--label", "existing"]),
        &mut env,
        &mut io,
    )?;

    assert!(io.stderr.is_empty() && io.prompts.is_empty());
    let out = io.stdout_str();
    assert!(out.contains(
        "This recovery key already has an account on development: 11111111-1111-4111-8111-111111111111."
    ));
    assert!(out.contains("(existing)"));
    assert_eq!(
        env.key_store
            .resolve_identity(TargetName::Development, Some("existing"))?
            .user_id,
        "11111111-1111-4111-8111-111111111111"
    );
    {
        let st = lock_state(&state)?;
        assert_eq!((st.register_calls, st.logout_calls), (0, 1));
    }

    // Repeating with --key-stdin + --api-url leaves the Keychain untouched.
    let custom_origin = "http://127.0.0.1:4123";
    let (mut stdin_env, stdin_state) = make_register_env(custom_origin, None);
    lock_state(&stdin_state)?
        .accounts
        .insert(alice.fingerprint, existing_record);
    let mut stdin_io = MockIo::with_secret(&alice.phrase);
    run_cli(
        &argv(&["register", "--key-stdin", "--api-url", custom_origin]),
        &mut stdin_env,
        &mut stdin_io,
    )?;
    assert_eq!(
        stdin_io.stdout_str().trim(),
        "This recovery key already has an account on http://127.0.0.1:4123: 11111111-1111-4111-8111-111111111111."
    );
    assert_eq!(
        stdin_env
            .key_store
            .read_index(TargetName::Production)?
            .identities
            .len(),
        0
    );
    Ok(())
}

#[test]
fn key_stdin_accept_terms_registers_non_tty_without_keychain_write() -> Result<(), CliError> {
    let alice = make_identity(0x43)?;
    let (mut env, state) = make_register_env("http://127.0.0.1:4321", None);

    let mut io = MockIo::with_secret(&alice.phrase);
    run_cli(
        &argv(&[
            "register",
            "--key-stdin",
            "--accept-terms",
            "--api-url",
            "http://127.0.0.1:4321/",
            "--ephemeral",
            "--trace",
        ]),
        &mut env,
        &mut io,
    )?;

    assert_eq!(io.prompts.len(), 0);
    assert!(io.stderr.iter().any(|l| l == "Agreed with --accept-terms."));
    assert!(io.stderr.iter().any(|l| l.contains("POST /auth/register")));
    let out = io.stdout_str();
    let lines: Vec<&str> = out.lines().collect();
    assert_eq!(lines.len(), 1);
    assert!(lines.first().is_some_and(|l| {
        l.starts_with("Registered ") && l.ends_with(" on http://127.0.0.1:4321.")
    }));

    {
        let st = lock_state(&state)?;
        assert_eq!((st.register_calls, st.logout_calls), (1, 1));
    }
    for target in [
        TargetName::Production,
        TargetName::Staging,
        TargetName::Development,
    ] {
        assert_eq!(env.key_store.read_index(target)?.identities.len(), 0);
    }
    Ok(())
}

#[test]
fn refuses_without_accept_terms_on_non_tty_and_on_tty_decline() -> Result<(), CliError> {
    let alice = make_identity(0x44)?;
    let (mut env, state) = make_register_env(TargetName::Development.api_origin(), None);

    let mut non_tty_io = MockIo::with_secret(&alice.phrase);
    let err = run_cli(
        &argv(&["register", "--env", "development"]),
        &mut env,
        &mut non_tty_io,
    )
    .err();
    assert!(
        matches!(err, Some(CliError::Runtime(ref msg)) if msg == LEGAL_TERMS_REQUIRED_MESSAGE),
        "expected legal terms refusal, got {err:?}"
    );
    assert!(non_tty_io.prompts.is_empty() && non_tty_io.stdout.is_empty());
    assert_eq!(non_tty_io.stderr.len(), 3);

    for answer in [Some("no"), Some("y"), Some(""), None] {
        let mut tty_io = MockIo::with_secret(&alice.phrase);
        tty_io.is_tty = true;
        if let Some(line) = answer {
            tty_io.lines.push_back(line.to_owned());
        }
        let tty_err = run_cli(
            &argv(&["register", "--env", "development"]),
            &mut env,
            &mut tty_io,
        )
        .err();
        assert!(
            matches!(tty_err, Some(CliError::Runtime(ref msg)) if msg == LEGAL_TERMS_REQUIRED_MESSAGE),
            "expected TTY decline refusal for {answer:?}, got {tty_err:?}"
        );
        assert_eq!(tty_io.prompts, vec!["Type yes to agree: ".to_owned()]);
        assert_eq!(tty_io.stdout.len(), 0);
    }

    {
        let st = lock_state(&state)?;
        assert_eq!((st.register_calls, st.logout_calls), (0, 0));
    }
    assert_eq!(
        env.key_store
            .read_index(TargetName::Development)?
            .identities
            .len(),
        0
    );
    Ok(())
}

#[test]
fn handles_legal_terms_outdated_duplicate_conflict_label_conflict_and_probe_faults()
-> Result<(), CliError> {
    let alice = make_identity(0x45)?;
    let bob = make_identity(0x46)?;
    let (mut env, state) = make_register_env(TargetName::Development.api_origin(), None);

    // 1. Server 409 legal_terms_outdated refusal.
    lock_state(&state)?.register_mode =
        RegisterServerMode::LegalTermsOutdated("Updated to 2027-01-01".to_owned());
    let mut outdated_io = MockIo::with_secret(&alice.phrase);
    let outdated_err = run_cli(
        &argv(&["register", "--env", "development", "--accept-terms"]),
        &mut env,
        &mut outdated_io,
    )
    .err();
    assert!(matches!(
        outdated_err,
        Some(CliError::Runtime(ref msg))
            if msg.contains(LEGAL_TERMS_VERSION)
                && msg.contains("outdated")
                && msg.contains("Updated to 2027-01-01")
                && msg.contains("update tearleads")
    ));
    assert_eq!(outdated_io.stdout.len(), 0);
    assert_eq!(
        env.key_store
            .read_index(TargetName::Development)?
            .identities
            .len(),
        0
    );

    // 2. Concurrent duplicate signing key 409 refusal.
    lock_state(&state)?.register_mode =
        RegisterServerMode::DuplicateSigningKey("Key already registered".to_owned());
    let mut dup_io = MockIo::with_secret(&alice.phrase);
    let dup_err = run_cli(
        &argv(&["register", "--env", "development", "--accept-terms"]),
        &mut env,
        &mut dup_io,
    )
    .err();
    assert!(
        matches!(dup_err, Some(CliError::Runtime(ref msg)) if msg.contains("already registered"))
    );

    // 3. Non-404 probe errors (503 / 2FA) fail fast without prompting terms or registering.
    for fault in [ProbeFault::ServerError, ProbeFault::TwoFactorRequired] {
        let prior_registers = {
            let mut st = lock_state(&state)?;
            st.probe_fault = fault;
            st.register_calls
        };
        let mut fault_io = MockIo::with_secret(&alice.phrase);
        let fault_err = run_cli(
            &argv(&["register", "--env", "development", "--accept-terms"]),
            &mut env,
            &mut fault_io,
        )
        .err();
        assert!(fault_err.is_some() && fault_io.stderr.is_empty());
        assert_eq!(lock_state(&state)?.register_calls, prior_registers);
    }

    // 4. Label conflict fails before probing the API or prompting for legal terms.
    let _ = env.key_store.save_identity(
        TargetName::Development,
        SavedIdentity {
            signing_fingerprint: bob.fingerprint,
            user_id: "user-bob".to_owned(),
            label: Some("work".to_owned()),
        },
        &Zeroizing::new(bob.phrase),
    )?;
    let prior_challenges = lock_state(&state)?.challenge_calls;
    let mut label_io = MockIo::with_secret(&alice.phrase);
    let label_err = run_cli(
        &argv(&[
            "register",
            "--env",
            "development",
            "--label",
            "work",
            "--accept-terms",
        ]),
        &mut env,
        &mut label_io,
    )
    .err();
    assert!(
        matches!(label_err, Some(CliError::Runtime(ref msg)) if msg.contains("already used by another identity"))
    );
    assert_eq!(label_io.stderr.len(), 0);
    assert_eq!(lock_state(&state)?.challenge_calls, prior_challenges);

    // 5. Unavailable keychain fails fast BEFORE probing/registering unless --key-stdin is used.
    let mut unavail_env = make_unavailable_keychain_env(Arc::clone(&state));
    let mut unavail_io = MockIo::with_secret(&alice.phrase);
    let unavail_err = run_cli(
        &argv(&["register", "--env", "development", "--accept-terms"]),
        &mut unavail_env,
        &mut unavail_io,
    )
    .err();
    assert!(matches!(unavail_err, Some(CliError::Host(_))));
    assert_eq!(lock_state(&state)?.challenge_calls, prior_challenges);
    Ok(())
}
