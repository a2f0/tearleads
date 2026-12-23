//! A history that is read from its beginning and holds a change that cannot be imported. After it
//! the checks build the history anew. That may take only so many bytes for one page, and what
//! comes after them is put off.

#![allow(clippy::unwrap_used, clippy::indexing_slicing)]

use serde_json::{Value, json};
use tearleads_client::ports::SqlValue;

use super::super::{DEVICE_ID, ORG_ID, TestActor, USER_ID};
use super::{
    DAMAGE, Device, FOLDER, KIND, NAME, Server, expect_untouched, name_sync, read_pages,
    renamed_elsewhere, with_new_document,
};
use crate::sync::SyncError;
use crate::sync::step_doc::PullFinishAction;
use crate::sync::step_doc_pull::DrainPullPagesStep;
use crate::sync::step_doc_verify::{VerifyDocumentHistoryStepMachine, VerifyPhase};

const NO_REBUILD: Option<usize> = Some(0);
const LIMIT_OF_PAGES: usize = 64;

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
    assert_eq!(report["reason"], "unsettled");
    assert_eq!(server.reads, LIMIT_OF_PAGES);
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
        LIMIT_OF_PAGES,
    );
}
