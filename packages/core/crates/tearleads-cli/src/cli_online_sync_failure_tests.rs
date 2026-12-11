use std::sync::atomic::Ordering;

use tearleads_host::clock_rng::{NativeClock, NativeRng};
use tearleads_host::identity_store::RecoveryKeyStore;
use tearleads_host::keychain::MemoryKeychain;

use crate::error::CliError;
use crate::io_ctx::CliEnv;
use crate::online_sync_mock_server::OnlineSyncMockServer;
use crate::runner::{NativeHttpFactory, run_cli};
use crate::test_support::{MockIo, TempDirGuard, argv, make_identity};

#[test]
fn online_sync_fails_closed_on_container_and_document_projection_failures() -> Result<(), CliError>
{
    let fill = 0x52_u8;
    let id = make_identity(fill)?;
    let server = OnlineSyncMockServer::start(fill, String::new())?;
    let tmp = TempDirGuard::new("sync-fail")?;
    let mut env = CliEnv {
        key_store: RecoveryKeyStore::new(MemoryKeychain::default()),
        http_factory: NativeHttpFactory,
        data_dir: None,
        clock: NativeClock,
        rng: NativeRng,
        trace_by_default: false,
    };

    // 1. Document projection Failure (HTTP 403) MUST fail `backup` and write NO
    // partial `.tbu` archive, while still revoking the CLI session via logout.
    server
        .counters
        .fail_doc_projection
        .store(true, Ordering::Relaxed);
    let doc_fail_tbu = tmp.path().join("doc-fail.tbu");
    let doc_fail_s = doc_fail_tbu.to_string_lossy().into_owned();
    let mut doc_io = MockIo::with_secret(&id.phrase);
    let doc_err = run_cli(
        &argv(&[
            "backup",
            &doc_fail_s,
            "--key-stdin",
            "--api-url",
            &server.origin,
            "--no-password",
        ]),
        &mut env,
        &mut doc_io,
    )
    .err();
    assert!(
        matches!(doc_err, Some(CliError::Runtime(ref m)) if m.contains("document projection") && m.contains("403")),
        "expected document projection failure error, got {doc_err:?}"
    );
    assert!(
        !doc_fail_tbu.exists(),
        "partial backup archive must NOT be written when document projection fails"
    );
    assert_eq!(server.counters.logout_calls.load(Ordering::Relaxed), 1);

    // 2. Container projection Failure (HTTP 403) MUST fail both `ls` and `backup`
    // cleanly rather than silently continuing with unverified/missing KEKs.
    server.reset_counters();
    server
        .counters
        .fail_doc_projection
        .store(false, Ordering::Relaxed);
    server
        .counters
        .fail_container_projection
        .store(true, Ordering::Relaxed);
    let mut ls_io = MockIo::with_secret(&id.phrase);
    let ls_err = run_cli(
        &argv(&["ls", "--key-stdin", "--api-url", &server.origin]),
        &mut env,
        &mut ls_io,
    )
    .err();
    assert!(
        matches!(ls_err, Some(CliError::Runtime(ref m)) if m.contains("container projection") && m.contains("403")),
        "expected container projection failure error on ls, got {ls_err:?}"
    );
    assert_eq!(server.counters.logout_calls.load(Ordering::Relaxed), 1);

    let ctr_fail_tbu = tmp.path().join("ctr-fail.tbu");
    let ctr_fail_s = ctr_fail_tbu.to_string_lossy().into_owned();
    let mut bkp_io = MockIo::with_secret(&id.phrase);
    let bkp_err = run_cli(
        &argv(&[
            "backup",
            &ctr_fail_s,
            "--key-stdin",
            "--api-url",
            &server.origin,
            "--no-password",
        ]),
        &mut env,
        &mut bkp_io,
    )
    .err();
    assert!(
        matches!(bkp_err, Some(CliError::Runtime(ref m)) if m.contains("container projection") && m.contains("403")),
        "expected container projection failure error on backup, got {bkp_err:?}"
    );
    assert!(
        !ctr_fail_tbu.exists(),
        "partial backup archive must NOT be written when container projection fails"
    );
    assert_eq!(server.counters.logout_calls.load(Ordering::Relaxed), 2);
    Ok(())
}
