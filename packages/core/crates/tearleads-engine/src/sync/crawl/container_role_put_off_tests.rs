//! A history that is read from its beginning and holds a change that cannot be imported. After it
//! the checks build the history anew. That may take only so many bytes for one page, and what
//! comes after them is put off.

#![allow(clippy::unwrap_used, clippy::indexing_slicing)]

use serde_json::{Value, json};
use tearleads_client::ports::SqlValue;
use tearleads_client::repos::document_runtime::{
    LoroRuntimeAttemptInput, record_loro_runtime_attempt, set_loro_isolation,
};
use tearleads_client::repos::verdicts::MAX_LORO_RUNTIME_ATTEMPTS;

use super::super::{DEVICE_ID, NOW, ORG_ID, Ports, Storage, TestActor, USER_ID};
use super::{
    DAMAGE, Device, FOLDER, KIND, NAME, Server, expect_untouched, name_sync, read_pages,
    renamed_elsewhere, with_new_document,
};
use crate::sync::SyncError;
use crate::sync::document_loro_isolation::LoroWindowPolicy;
use crate::sync::document_pull::DOCUMENT_VERDICT_JUDGE;
use crate::sync::step_doc::PullFinishAction;
use crate::sync::step_doc_verify::{VerifyDocumentHistoryStepMachine, VerifyPhase};
use crate::sync::steps::doc::step_doc_pull::DrainPullPagesStep;

const NO_REBUILD: Option<usize> = Some(0);
const LIMIT_OF_PAGES: usize = 64;
const REPEATED_CURSOR_READS: usize = 2;

/// A device that holds what `server` has, and that writes with the number of `writer`.
fn twin_of(writer: &mut Device, seed: u8, server: &mut Server) -> Device {
    let actor = TestActor::new(seed, ORG_ID, USER_ID, DEVICE_ID);
    let mut twin = Device::new(&actor, 9, writer.seed);
    twin.sync_name(server).unwrap();
    let salts = writer.sql("SELECT peer_salt FROM documents").rows;
    let Some(SqlValue::Text(salt)) = salts[0].columns.get("peer_salt") else {
        panic!("no number: {salts:?}");
    };
    let _ = twin.sql(&format!("UPDATE documents SET peer_salt = '{salt}'"));
    assert_eq!(twin.writer().peer_id, writer.writer().peer_id);
    twin
}

/// The first change is by one device, and the other three are by `writer`. Behind the first of
/// these is another one with the same number, which nobody can import.
fn history_with_a_reused_number(seed: u8) -> (Server, Device, Device) {
    let (mut server, reader, mut writer) = renamed_elsewhere(seed);
    for name in ["Costs", "Taxes"] {
        writer.rename(name).unwrap();
        writer.sync_name(&mut server).unwrap();
    }
    let later = server.updates.split_off(1);
    let mut twin = twin_of(&mut writer, seed, &mut server);
    twin.rename("Rent").unwrap();
    twin.sync_name(&mut server).unwrap();
    let reused = server.updates.split_off(1);
    server.updates.extend(later);
    server.updates.splice(2..2, reused);
    assert_eq!(server.updates.len(), 5);
    (server, reader, writer)
}

fn whole_read(rebuild_budget: Option<usize>) -> DrainPullPagesStep {
    let [kind, folder, name] = [KIND, FOLDER, NAME].map(str::to_owned);
    let mut read = DrainPullPagesStep::verify_raw(kind, folder, name, Value::Null);
    read.verify.as_mut().unwrap().rebuild_budget_bytes = rebuild_budget;
    read
}

/// What "Verify history" says about the copy of `device`.
fn check(device: &mut Device, server: &mut Server, rebuild_budget: Option<usize>) -> Value {
    let mut check = VerifyDocumentHistoryStepMachine::new(KIND, FOLDER, NAME);
    check.phase = VerifyPhase::Drain(with_new_document(whole_read(rebuild_budget)));
    server.reads = 0;
    let stored = device.stored();
    let report = device
        .run(server, |deps, incoming| check.step(deps, incoming), |_| ())
        .unwrap();
    assert_eq!(device.stored(), stored);
    report
}

#[test]
fn a_check_goes_on_with_what_was_put_off() {
    let (mut server, _, mut writer) = history_with_a_reused_number(150);
    for (page_size, reads) in [(5, 2), (4, 3), (2, 4)] {
        server.page_size = page_size;

        let report = check(&mut writer, &mut server, NO_REBUILD);

        assert_eq!(server.reads, reads);
        assert_eq!(report["status"], "verified");
        assert_eq!(report["servedUpdateCount"], 5);
        assert_eq!(report["voidUpdateCount"], 1);
        let own = json!(writer.writer().peer_id.to_string());
        let ranges = report["ranges"].as_array().unwrap().iter();
        let ends = ranges.filter(|range| range["peerId"] == own);
        assert_eq!(
            ends.filter_map(|range| range["endCounter"].as_u64()).max(),
            Some(3)
        );
        assert_eq!(report, check(&mut writer, &mut server, None));
    }
}

/// The second change of `writer` is another one in this copy.
#[test]
fn a_check_finds_a_difference_in_what_was_put_off() {
    let seed = 151;
    let (mut server, _, mut writer) = history_with_a_reused_number(seed);
    let later = server.updates.split_off(2);
    let mut device = twin_of(&mut writer, seed, &mut server);
    device.rename("Rent").unwrap();
    server.updates.extend(later);

    for page_size in [5, 4] {
        server.page_size = page_size;
        let report = check(&mut device, &mut server, NO_REBUILD);
        assert_eq!(report["status"], "mismatch");
    }
}

/// The server says in the middle that the read is out of date, so it starts again.
#[test]
fn a_check_that_starts_again_counts_nothing_twice() {
    let (mut server, _, mut writer) = history_with_a_reused_number(152);
    server.page_size = 4;
    let report = check(&mut writer, &mut server, None);

    for (rebuild_budget, refused, reads) in [(None, 2, 4), (NO_REBUILD, 3, 6)] {
        server.refuses = Some((refused, 409));
        assert_eq!(check(&mut writer, &mut server, rebuild_budget), report);
        assert_eq!(server.reads, reads);
    }
}

#[test]
fn a_check_without_an_end_gives_no_verdict() {
    let (mut server, _, mut writer) = history_with_a_reused_number(153);
    server.page_size = 1;
    server.endless = true;

    let report = check(&mut writer, &mut server, None);

    assert_eq!(report["status"], "unavailable");
    assert_eq!(report["reason"], "rejected");
    assert_eq!(server.reads, REPEATED_CURSOR_READS);
}

#[test]
fn a_check_streams_past_64_pages_and_respects_configured_update_cap() {
    let (mut server, _, mut writer) = renamed_elsewhere(158);
    server.page_size = 32;
    let mut next_seed = 10_u8;
    for idx in 0..68_u8 {
        // `TestRng` has an 8-bit state; pick a seed whose generated outbox UUID
        // does not collide with any earlier update ID (including those from
        // `renamed_elsewhere`), regardless of how many RNG bytes sync draws.
        loop {
            let candidate =
                crate::sync::document_write::random_uuid_v4(&mut crate::test_support::TestRng(
                    next_seed,
                ))
                .unwrap();
            let seed = next_seed;
            next_seed = next_seed.wrapping_add(1);
            if !server.updates.iter().any(|u| u["id"] == candidate) {
                writer.rng.0 = seed;
                break;
            }
        }
        writer.rename(&format!("Name-{idx}")).unwrap();
        writer.sync_name(&mut server).unwrap();
    }
    assert_eq!(server.updates.len(), 70);
    server.page_size = 1;

    // Streams cleanly past the legacy 64-page ceiling (70 single-update pages).
    let mut verify = VerifyDocumentHistoryStepMachine::new(KIND, FOLDER, NAME);
    verify.phase = VerifyPhase::Drain(with_new_document(whole_read(None)));
    server.reads = 0;
    let report = writer
        .run_with_budget(&mut server, 128, |deps, inc| verify.step(deps, inc), |_| ())
        .unwrap();
    assert_eq!(server.reads, 70);
    assert_eq!(report["status"], "verified");
    assert_eq!(report["servedUpdateCount"], 70);

    // Enforces configured max_updates bound cleanly with `reason: "too_large"`.
    let mut capped = VerifyDocumentHistoryStepMachine::new(KIND, FOLDER, NAME).with_max_updates(10);
    let mut drain = whole_read(None);
    drain.verify.as_mut().unwrap().max_updates = 10;
    capped.phase = VerifyPhase::Drain(with_new_document(drain));
    server.reads = 0;
    let capped_report = writer
        .run_with_budget(&mut server, 32, |deps, inc| capped.step(deps, inc), |_| ())
        .unwrap();
    assert_eq!(capped_report["status"], "unavailable");
    assert_eq!(capped_report["reason"], "too_large");
}

#[test]
fn a_damaged_name_is_read_to_its_end() {
    let (mut server, mut device, _) = history_with_a_reused_number(154);
    for (page_size, reads) in [(5, 2), (4, 3), (2, 4)] {
        server.page_size = page_size;
        server.reads = 0;
        device.damage_name();
        let damage = Box::new(SyncError::protocol(DAMAGE));
        let after = PullFinishAction::ReplaceDamagedName(damage);
        let mut sync = name_sync();
        sync.phase = read_pages(whole_read(NO_REBUILD), after);

        assert_eq!(device.sync_while(&mut server, sync, |_| ()), Ok(()));

        assert_eq!(device.shown_name().as_deref(), Some("Taxes"));
        assert_eq!(server.reads, reads);
    }
}

#[test]
fn a_damaged_name_without_an_end_stays() {
    let (mut server, mut device, _) = history_with_a_reused_number(155);
    server.page_size = 1;
    server.endless = true;
    device.damage_name();

    expect_untouched(
        &mut server,
        &mut device,
        name_sync(),
        DAMAGE,
        REPEATED_CURSOR_READS,
    );
}

#[test]
fn a_check_skips_final_loro_runtime_void_and_recovers_window_open_error() {
    let (mut server, _, mut writer) = history_with_a_reused_number(156);
    let poisoned_id = server.updates[4]["id"].as_str().unwrap().to_owned();
    for _ in 0..MAX_LORO_RUNTIME_ATTEMPTS {
        let _ = record_loro_runtime_attempt(
            &mut writer.db,
            &LoroRuntimeAttemptInput {
                app_kind: KIND,
                local_id: FOLDER,
                document_id: NAME,
                update_id: &poisoned_id,
                judge: DOCUMENT_VERDICT_JUDGE,
                message: "crash",
                now_iso: NOW,
            },
        )
        .unwrap();
    }
    // Corrupt the signed writeHeader so any attempt to verify/decrypt/import
    // the final LoroRuntime void fails instead of skipping it.
    server.updates[4]["writeHeader"]["signature"] = json!("AAAA");

    let deferred_id = server.updates[3]["id"].as_str().unwrap().to_owned();
    let report = check(&mut writer, &mut server, None);
    assert_eq!(report["servedUpdateCount"], 5);
    assert_eq!(report["voidUpdateCount"], 2);
    let has_update_3 = |rep: &Value| {
        rep["ranges"]
            .as_array()
            .unwrap()
            .iter()
            .any(|range| range["updateId"] == deferred_id)
    };
    assert!(has_update_3(&report));

    // With NO_REBUILD, update 2 dirties scratch, update 3 is deferred, and
    // update 4 is a known final LoroRuntime void judged even while Deferring;
    // retry must still judge update 3 and never double-count update 4.
    let deferred_report = check(&mut writer, &mut server, NO_REBUILD);
    assert_eq!(deferred_report["servedUpdateCount"], 5);
    assert_eq!(deferred_report["voidUpdateCount"], 2);
    assert!(has_update_3(&deferred_report));
    assert_eq!(deferred_report, report);

    // An error while opening the History window must call end_loro_window()
    // so the lifetime does not stay stuck in Reading.
    writer
        .exec
        .set_loro_window_policy(LoroWindowPolicy::CountVisibleDeaths);
    let _ = writer.sql(
        "CREATE TEMP TRIGGER fail_loro_win BEFORE INSERT ON \"document_loro_windows\" \
         BEGIN SELECT RAISE(ABORT, 'injected window open error'); END",
    );
    let mut failing = VerifyDocumentHistoryStepMachine::new(KIND, FOLDER, NAME);
    failing.phase = VerifyPhase::Drain(with_new_document(whole_read(None)));
    let err = writer
        .run(&mut server, |deps, inc| failing.step(deps, inc), |_| ())
        .unwrap_err();
    assert!(err.contains("injected window open error"), "got: {err}");
    let _ = writer.sql("DROP TRIGGER fail_loro_win");

    let next = writer.exec.begin_loro_read_window(1).unwrap();
    assert!(
        next.as_ref().counts,
        "lifetime must return to Idle after open_loro_window error"
    );
    writer.exec.end_loro_window();
}

#[test]
fn an_isolating_sync_pull_crosses_64_single_update_pages() {
    let (mut server, mut reader, _) = renamed_elsewhere(157);
    server.page_size = 1;
    server.endless = true;

    // Non-isolating sync still stops at the 64-page ceiling.
    let err = reader.sync_name(&mut server).unwrap_err();
    assert!(err.contains("exceeded 64 pages"), "got: {err}");
    assert_eq!(server.reads, LIMIT_OF_PAGES);

    // Isolating sync (`maxPageUpdates: 1`) crosses page 64 cleanly.
    server.reads = 0;
    server.endless = true;
    set_loro_isolation(&mut reader.db, KIND, FOLDER, Some((NAME, r#"["u-other"]"#))).unwrap();
    let mut sync = name_sync();
    let mut incoming = None;
    let mut finished = false;
    for _ in 0..80 {
        let mut deps = crate::sync::step_http::StepRuntimeDeps::<Ports<'_>> {
            exec: &mut reader.exec,
            storage: &mut Storage {
                db: &mut reader.db,
                busy_after: &mut reader.busy_after,
            },
            blob_store: None,
            crypto: &crate::blobs::PureRustBulkCrypto,
            rng: &mut reader.rng,
            held_citations: &mut reader.held,
            editing_sessions: None,
            env: crate::sync::steps::step_machine_attach_security_tests::SEC_ENV,
        };
        match sync.step(&mut deps, incoming.take()).unwrap() {
            crate::sync::step_http::SyncStepProgress::NeedHttp(req) => {
                if server.reads >= 66 {
                    server.endless = false;
                }
                incoming = Some(Ok(server.answer(&req)));
            }
            crate::sync::step_http::SyncStepProgress::Done(()) => {
                finished = true;
                break;
            }
        }
    }
    assert!(finished, "isolating pull did not finish");
    assert!(server.reads > LIMIT_OF_PAGES, "reads: {}", server.reads);
}
