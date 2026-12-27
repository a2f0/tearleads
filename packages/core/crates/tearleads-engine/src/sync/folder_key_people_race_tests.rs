//! Folders that change, and answers that get lost, while they get a key for Carol's new one.
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use serde_json::Value;
use tearleads_client::ports::HttpPort;
use tearleads_sqlite::NativeSqliteConnection;

use crate::blobs::PureRustBulkCrypto;
use crate::sync::SyncError;
use crate::sync::step_recipient_refresh::MutationPorts;
use crate::test_support::FixedClock;

use super::super::fixture::devices_of;
use super::super::server_fixture::Lane;
use super::{
    DOCUMENT_READ, EVERY_WRITE, FOLDER_READ, NOW, REKEY_ROOT, REKEY_SUB, SUB, Server, Shared,
    SplitMixRng, Write, json, share_container_at,
};

type Ports<'p, 'c> = MutationPorts<
    'p,
    'c,
    NativeSqliteConnection,
    dyn HttpPort + 'c,
    FixedClock,
    PureRustBulkCrypto,
    SplitMixRng,
>;

pub(super) fn ports_of<'p, 'c>(l: &'p mut Lane<'_, 'c>) -> Ports<'p, 'c> {
    MutationPorts {
        exec: l.exec,
        storage: l.db,
        client: l.client,
        crypto: &PureRustBulkCrypto,
        rng: l.rng,
        held: l.held,
    }
}

/// The folder that this device `held`, as something new is encrypted for it.
fn keys_renewed(l: &mut Lane<'_, '_>, held: &Value) -> Result<Value, SyncError> {
    ports_of(l).folder_for_wrapping(held.clone(), NOW)
}

/// Another device gives the folders their keys while this one reads them.
#[test]
fn a_folder_that_has_got_its_key_meanwhile_gets_no_further_one() {
    for write in EVERY_WRITE {
        let mut other = Shared::new();
        let earlier = other.case.document_in(&other.sub);
        let server = other.server(&earlier);
        let lane = other.lane_for(&other.case.world.alice);
        let done = other.write(lane, &server, Write::Edit, 1);
        assert_eq!(done.rekeys(), [REKEY_ROOT, REKEY_SUB]);
        for shown_first in [vec![&earlier], vec![&earlier, &other.sub]] {
            server.show_first(&shown_first);
            let mut shared = Shared::new();
            let lane = shared.lane_for(&shared.case.world.alice);
            let sent = shared.write(lane, &server, write, 1);
            let label = format!("{write:?}, {}: {:?}", shown_first.len(), sent.steps());
            sent.assert_written(write, &label);
            assert!(sent.rekeys().is_empty(), "{label}");
            if write != Write::NewNote {
                assert_eq!(sent.count(DOCUMENT_READ), 2, "{label}");
            }
        }
    }
}

/// Both folders are shared with Carol, and the server shows `SUB` to nobody any more. That is
/// found out once, not for each of them.
#[test]
fn a_held_folder_that_cannot_be_read_is_asked_for_once() {
    let mut shared = Shared::with_sub(|case, sub| {
        let (alice, carol) = (&case.world.alice, &case.world.carol);
        share_container_at(&mut SplitMixRng(0xCC), &sub, alice, carol, "read", NOW).0
    });
    let server = Server::of(&[&shared.root, &shared.sub], None).closing(SUB);
    let exec = shared.lane_for(&shared.case.world.alice);
    let held = shared.sub.clone();
    let sent = shared.case.run(exec, &server, |l| {
        for _ in 0..3 {
            assert_eq!(keys_renewed(l, &held)?, held);
        }
        Ok(())
    });
    assert!(sent.result.is_ok(), "{:?}", sent.result);
    assert_eq!(sent.steps(), [FOLDER_READ]);
}

/// This device holds a copy of `SUB` from before it was shared with Bob. The server takes no
/// key for that state.
#[test]
fn a_held_folder_is_read_before_it_gets_a_key() {
    for is_closed in [false, true] {
        let mut shared = Shared::below();
        let (alice, bob) = (&shared.case.world.alice, &shared.case.world.bob);
        let rng = &mut SplitMixRng(0xB1);
        let (now, _) = share_container_at(rng, &shared.sub, alice, bob, "read", NOW);
        let mut server = Server::of(&[&shared.root, &now], None);
        if is_closed {
            server = server.closing(SUB);
        }
        let mut exec = shared.lane_for(alice);
        exec.register_user_target(bob.target.clone());
        let bobs = devices_of(bob);
        let _ = exec.trusted_chain_histories.insert("bob".to_owned(), bobs);
        let held = shared.sub.clone();
        let mut folder = Value::Null;
        let sent = shared.case.run(exec, &server, |l| {
            folder = keys_renewed(l, &held)?;
            Ok(())
        });
        let label = format!("closed: {is_closed}: {:?}", sent.steps());
        assert!(sent.result.is_ok(), "{label}: {:?}", sent.result);
        if is_closed {
            assert_eq!(folder, held, "{label}");
            assert_eq!(sent.steps(), [FOLDER_READ], "{label}");
        } else {
            let now = server.folder(&json!(SUB));
            assert_eq!(folder["path"], now["path"], "{label}");
            assert_eq!(sent.rekeys(), [REKEY_SUB], "{label}");
            assert_eq!(shared.opened_by_carol(&sent), [0, 1], "{label}");
        }
    }
}

/// `SUB` is outdated once `ROOT` has its new key, so nothing may be written before it has
/// one too. That is so as well if this device does not know whether `ROOT` got the key.
#[test]
fn nothing_is_written_if_the_server_is_gone_after_the_new_key() {
    for write in EVERY_WRITE {
        for (is_lost, below) in [(false, false), (true, false), (true, true)] {
            let mut shared = if below {
                Shared::below()
            } else {
                Shared::new()
            };
            let document = shared.case.document_in(&shared.sub);
            let mut server = shared.server(&document).gone_after_a_rekey();
            if is_lost {
                server = server.losing_the_first_answer();
            }
            let lane = shared.lane_for(&shared.case.world.alice);
            let sent = shared.write(lane, &server, write, 1);
            let label = format!("{write:?}, lost: {is_lost}: {:?}", sent.steps());
            assert_eq!(sent.steps().last(), Some(&FOLDER_READ), "{label}");
            let is_gone =
                matches!(sent.result, Err(SyncError::HttpStatus(ref http)) if http.status == 503);
            assert!(is_gone, "{label}: {:?}", sent.result);
        }
    }
}

/// The server took the new key, so what this device had read of the folder and of the
/// document is outdated.
#[test]
fn a_key_whose_answer_was_lost_is_used() {
    for write in EVERY_WRITE {
        let above: (_, &[&str]) = (Shared::new(), &[REKEY_ROOT, REKEY_SUB]);
        for (mut shared, asked) in [above, (Shared::below(), &[REKEY_SUB])] {
            let document = shared.case.document_in(&shared.sub);
            let server = shared.server(&document).losing_the_first_answer();
            let lane = shared.lane_for(&shared.case.world.alice);
            let sent = shared.write(lane, &server, write, 1);
            let label = format!("{write:?} after {asked:?}");
            sent.assert_written(write, &label);
            assert_eq!(sent.rekeys(), asked, "{label}");
            assert_eq!(shared.opened_by_carol(&sent), [0, 1], "{label}");
            if write != Write::NewNote {
                let steps = sent.steps();
                let last_key = steps.iter().rposition(|it| it.ends_with("/rekey")).unwrap();
                assert!(
                    steps[last_key..].contains(&DOCUMENT_READ),
                    "{label}: {steps:?}"
                );
            }
        }
    }
}
