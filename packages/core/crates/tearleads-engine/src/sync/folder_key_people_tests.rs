//! Carol removed a device, so she has a new key. The folders that are shared with her by
//! name get one too if the writer can give it, and nobody has to wait for that.
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use serde_json::{Value, json};
use tearleads_client::repos::checkpoints::pin_principal_policy_owner;

use crate::sync::mutations::{ContainerShareRecipient, GroupPrincipalPolicyRef};
use crate::sync_container_query_helpers::{share_container_at, share_container_to};
use crate::sync_container_stale_projection_helpers::{NOW, folder_in, opened_with};
use crate::sync_container_test_helpers::{SplitMixRng, UserActor, make_group_policy};
use crate::test_support::TestRng;

use super::super::SyncError;
use super::super::executor::DefaultSyncLaneExecutor;
use super::fixture::{DOCUMENT, ROOT, Removed, SUB, devices_of, served_in};
use super::repair_tests::{create_the_note, sync_the_note};
use super::server_fixture::{Lane, Sent, Server, sync_the_file};

const FOLDER_READ: &str = "/containers/writer-projections/query";
const DOCUMENT_READ: &str = "/documents/writer-projections/query";
const REKEY_ROOT: &str = "/containers/ctr-root/rekey";
const REKEY_SUB: &str = "/containers/ctr-sub/rekey";

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Write {
    NewNote,
    Edit,
    File,
}

const EVERY_WRITE: [Write; 3] = [Write::NewNote, Write::Edit, Write::File];

/// `ROOT` is shared with Carol and with a group, and `SUB` is in it.
struct Shared {
    case: Removed,
    root: Value,
    sub: Value,
    /// Carol with the key that she has since the removal.
    carol: UserActor,
    group: GroupPrincipalPolicyRef,
}

impl Shared {
    fn new() -> Self {
        Self::with_sub(|_, sub| sub)
    }

    fn with_sub(then: impl FnOnce(&Removed, Value) -> Value) -> Self {
        let mut case = Removed::new();
        pin_principal_policy_owner(&mut case.world.db, "group", "staff", "org-1").unwrap();
        let (alice, carol) = (&case.world.alice, &case.world.carol);
        let rng = &mut SplitMixRng(0xCA);
        let (group, ..) = make_group_policy(&mut TestRng(45), "staff", &[]);
        let staff = ContainerShareRecipient::Group {
            policy: &group,
            access_level: "write",
        };
        let (root, _) = share_container_to(rng, &case.world.current, alice, &staff, NOW);
        let (root, _) = share_container_at(rng, &root, alice, carol, "read", NOW);
        let sub = then(&case, folder_in(&mut TestRng(95), &root, SUB, alice));
        let mut newer = UserActor::new(&mut TestRng(77), "org-1", "carol", "dev-c");
        newer.target.user_key_epoch = 2;
        newer.target.user_device_state_hash = "c2".repeat(32);
        Self {
            case,
            root,
            sub,
            carol: newer,
            group,
        }
    }

    /// `SUB` is shared with Dana too.
    fn with_dana_below() -> Self {
        Self::with_sub(|case, sub| {
            let dana = UserActor::new(&mut TestRng(61), "org-1", "dana", "dev-d");
            let alice = &case.world.alice;
            share_container_at(&mut SplitMixRng(0xDA), &sub, alice, &dana, "read", NOW).0
        })
    }

    /// `SUB` is shared with Carol, and `ROOT` is not.
    fn below() -> Self {
        let mut shared = Self::new();
        let (alice, carol) = (&shared.case.world.alice, &shared.case.world.carol);
        shared.root = shared.case.world.current.clone();
        let sub = folder_in(&mut TestRng(95), &shared.root, SUB, alice);
        let rng = &mut SplitMixRng(0xCB);
        shared.sub = share_container_at(rng, &sub, alice, carol, "read", NOW).0;
        shared
    }

    fn unaware_lane_for(&self, user: &UserActor) -> DefaultSyncLaneExecutor {
        let mut exec = self.case.lane_for(user);
        exec.register_group_policy(self.group.clone());
        exec
    }

    /// The lane of `user`, which has heard of the removal.
    fn lane_for(&self, user: &UserActor) -> DefaultSyncLaneExecutor {
        let mut exec = self.unaware_lane_for(user);
        exec.register_user_target(self.carol.target.clone());
        let mut devices = devices_of(&self.case.world.carol);
        let newest = self.carol.target.user_device_state_hash.clone();
        devices.state_hashes_by_version.push((2, newest));
        devices.head_version = 2;
        let _ = exec
            .trusted_chain_histories
            .insert("carol".to_owned(), devices);
        exec
    }

    fn server(&self, document: &Value) -> Server {
        Server::of(&[&self.root, &self.sub], Some(document))
    }

    /// Has `exec` write in `SUB`, as often as `times` says.
    fn write(
        &mut self,
        exec: DefaultSyncLaneExecutor,
        server: &Server,
        write: Write,
        times: usize,
    ) -> Sent {
        let made = (write != Write::NewNote).then_some(DOCUMENT);
        self.case.write_note(made, SUB);
        let mut blobs = (write == Write::File).then(|| {
            self.case.nothing_queued();
            self.case.attach_file()
        });
        self.case.run(exec, server, |l: &mut Lane<'_, '_>| {
            (0..times).try_for_each(|_| match (write, &mut blobs) {
                (Write::File, Some(blobs)) => match sync_the_file(l, blobs) {
                    // The server keeps the file, and its answer lacks this.
                    Err(SyncError::Protocol(why)) if why.contains("bind ack missing") => Ok(()),
                    other => other,
                },
                (Write::Edit, _) => sync_the_note(l),
                _ => match create_the_note(l, SUB) {
                    // The server keeps every new note, and answers with an error.
                    Err(SyncError::HttpStatus { status: 500, .. }) => Ok(()),
                    other => other,
                },
            })
        })
    }

    /// How many folder keys in `sent` Carol's key opens: the one from before the removal,
    /// and the one from after it.
    fn opened_by_carol(&self, sent: &Sent) -> [usize; 2] {
        [&self.case.world.carol, &self.carol].map(|carol| {
            let key = (&carol.kem_sk[..], carol.target.key_fingerprint.as_str());
            opened_with(&sent.requests, &[key])
        })
    }
}

fn rekeys(sent: &Sent) -> Vec<&str> {
    let mut steps = sent.steps();
    steps.retain(|step| step.ends_with("/rekey"));
    steps
}

/// How often `route` was asked.
fn asked_for(sent: &Sent, route: &str) -> usize {
    sent.steps().iter().filter(|step| **step == route).count()
}

/// Whether the write itself was sent, and nothing went wrong.
fn assert_written(sent: &Sent, write: Write, label: &str) {
    assert!(sent.result.is_ok(), "{label}: {:?}", sent.result);
    let route = match write {
        Write::NewNote => "/documents",
        Write::Edit => "/sync",
        Write::File => "/attachment-bindings",
    };
    let steps = sent.steps();
    assert!(
        steps.iter().any(|it| it.ends_with(route)),
        "{label}: {steps:?}"
    );
}

#[test]
fn a_folder_gets_a_new_key_before_something_is_written() {
    for write in EVERY_WRITE {
        let mut shared = Shared::new();
        let document = shared.case.document_in(&shared.sub);
        let server = shared.server(&document);
        let lane = shared.lane_for(&shared.case.world.alice);
        let sent = shared.write(lane, &server, write, 1);
        let label = format!("{write:?}");
        assert_written(&sent, write, &label);
        assert_eq!(rekeys(&sent), [REKEY_ROOT, REKEY_SUB], "{label}");
        assert_eq!(shared.opened_by_carol(&sent), [0, 1], "{label}");
    }
}

/// A device that has not heard of the removal writes as before.
#[test]
fn a_folder_with_current_keys_gets_no_new_one() {
    for write in EVERY_WRITE {
        let mut shared = Shared::new();
        let document = shared.case.document_in(&shared.sub);
        let server = shared.server(&document);
        let lane = shared.unaware_lane_for(&shared.case.world.alice);
        let sent = shared.write(lane, &server, write, 1);
        assert_written(&sent, write, &format!("{write:?}"));
        assert!(rekeys(&sent).is_empty(), "{write:?}");
    }
}

#[test]
fn a_refused_key_does_not_stop_the_write() {
    for write in EVERY_WRITE {
        for status in [403, 404, 409, 422, 429, 503] {
            let mut shared = Shared::new();
            let document = shared.case.document_in(&shared.sub);
            let refusal = json!({ "code": "refused", "error": "not now" });
            let server = shared.server(&document).refusing_rekeys(status, refusal);
            let lane = shared.lane_for(&shared.case.world.alice);
            let sent = shared.write(lane, &server, write, 1);
            let label = format!("{write:?} after {status}");
            assert_written(&sent, write, &label);
            assert_eq!(rekeys(&sent), [REKEY_ROOT], "{label}");
        }
    }
}

/// The server takes the key only together with one for a folder below, which nobody can read.
#[test]
fn a_key_that_another_folder_holds_back_does_not_stop_the_write() {
    for write in EVERY_WRITE {
        let mut shared = Shared::new();
        let document = shared.case.document_in(&shared.sub);
        let required = json!({
            "code": "container_descendant_rekeys_required", "error": "more",
            "requiredContainerIds": ["ctr-gone"],
        });
        let server = shared.server(&document).refusing_rekeys(409, required);
        let lane = shared.lane_for(&shared.case.world.alice);
        let sent = shared.write(lane, &server, write, 1);
        let label = format!("{write:?}: {:?}", sent.steps());
        assert_written(&sent, write, &label);
        assert_eq!(rekeys(&sent), [REKEY_ROOT], "{label}");
        let asked = sent.bodies(FOLDER_READ);
        let asks_below = |body: &&&Value| body["containerIds"] == json!(["ctr-gone"]);
        assert_eq!(asked.iter().filter(asks_below).count(), 1, "{label}");
    }
}

/// Each try costs requests, so a folder is tried again only if the answer says nothing
/// about its key.
#[test]
fn a_refused_key_is_not_asked_for_with_every_write() {
    let second_factor = "organization_two_factor_required";
    let answers = [
        (403, "refused", 1),
        (409, "refused", 1),
        (422, "refused", 1),
        (401, second_factor, 3),
        (402, "payment_required", 3),
        (429, "refused", 3),
        (503, "refused", 3),
    ];
    for (status, code, tries) in answers {
        let mut shared = Shared::new();
        let document = shared.case.document_in(&shared.sub);
        let refusal = json!({ "code": code, "error": "not now" });
        let server = shared.server(&document).refusing_rekeys(status, refusal);
        let lane = shared.lane_for(&shared.case.world.alice);
        let sent = shared.write(lane, &server, Write::NewNote, 3);
        assert_written(&sent, Write::NewNote, &status.to_string());
        assert_eq!(rekeys(&sent), vec![REKEY_ROOT; tries], "{status}");
    }
}

/// Carol removes another device after the server refused a folder key for her second one.
#[test]
fn a_refused_key_is_asked_for_again_once_somebody_has_a_newer_one() {
    let mut shared = Shared::new();
    let document = shared.case.document_in(&shared.sub);
    let refusal = json!({ "code": "refused", "error": "no" });
    let server = shared.server(&document).refusing_rekeys(403, refusal);
    let exec = shared.lane_for(&shared.case.world.alice);
    let mut third = shared.carol.target.clone();
    third.user_key_epoch = 3;
    shared.case.write_note(None, SUB);
    let sent = shared.case.run(exec, &server, |l| {
        let _ = create_the_note(l, SUB);
        let _ = create_the_note(l, SUB);
        l.exec.register_user_target(third);
        let _ = create_the_note(l, SUB);
        let _ = create_the_note(l, SUB);
        Ok(())
    });
    assert_eq!(rekeys(&sent), [REKEY_ROOT, REKEY_ROOT]);
}

/// The document says enough to write in it, whatever the server says of its folders.
#[test]
fn a_folder_that_cannot_be_read_does_not_stop_the_write() {
    for write in [Write::Edit, Write::File] {
        for closed in [ROOT, SUB] {
            let mut shared = Shared::new();
            let document = shared.case.document_in(&shared.sub);
            let server = shared.server(&document).closing(closed);
            let lane = shared.lane_for(&shared.case.world.alice);
            let sent = shared.write(lane, &server, write, 1);
            let label = format!("{write:?} without {closed}");
            assert_written(&sent, write, &label);
            assert!(rekeys(&sent).is_empty(), "{label}");
            // Nothing was changed, so nothing is read twice.
            let folders = if closed == SUB { 1 } else { 2 };
            assert_eq!(asked_for(&sent, FOLDER_READ), folders, "{label}");
            assert_eq!(asked_for(&sent, DOCUMENT_READ), 1, "{label}");
        }
    }
}

/// What is in the way in `SUB` says nothing about the other folders in `ROOT`.
#[test]
fn a_folder_that_cannot_be_read_is_only_given_up_for_itself() {
    let mut shared = Shared::new();
    let document = shared.case.document_in(&shared.sub);
    let server = shared.server(&document).closing(SUB);
    let exec = shared.lane_for(&shared.case.world.alice);
    let (root, sub) = (shared.root.clone(), shared.sub.clone());
    shared.case.write_note(Some(DOCUMENT), SUB);
    let mut owed = Vec::new();
    let sent = shared.case.run(exec, &server, |l| {
        let done = sync_the_note(l);
        owed = [&sub, &root]
            .map(|folder| l.exec.folder_keys_owed_to_people(folder).len())
            .to_vec();
        done
    });
    assert_written(&sent, Write::Edit, "closed");
    assert_eq!(owed, [0, 1]);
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
            let is_gone = matches!(sent.result, Err(SyncError::HttpStatus { status: 503, .. }));
            assert!(is_gone, "{label}: {:?}", sent.result);
        }
    }
}

/// Bob may write in `SUB` and nowhere above. Hearing of the removal costs him nothing.
#[test]
fn a_writer_who_may_not_change_the_folder_does_not_ask() {
    for write in EVERY_WRITE {
        let [unaware, aware] = [false, true].map(|has_heard| {
            let mut shared = Shared::with_sub(|case, sub| {
                let (alice, bob) = (&case.world.alice, &case.world.bob);
                share_container_at(&mut SplitMixRng(0xB0), &sub, alice, bob, "write", NOW).0
            });
            let document = shared.case.document_in(&shared.sub);
            let server = shared.server(&document);
            let bob = &shared.case.world.bob;
            let lane = if has_heard {
                shared.lane_for(bob)
            } else {
                shared.unaware_lane_for(bob)
            };
            let sent = shared.write(lane, &server, write, 1);
            assert_written(&sent, write, &format!("{write:?}"));
            sent
        });
        assert_eq!(aware.steps(), unaware.steps(), "{write:?}");
        assert!(rekeys(&aware).is_empty(), "{write:?}");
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
            assert_written(&sent, write, &label);
            assert_eq!(rekeys(&sent), asked, "{label}");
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

/// A new key of `ROOT` leaves `SUB` outdated, and nothing could be written there: nobody
/// says who Dana is, so `SUB` could not get one.
#[test]
fn a_folder_keeps_its_key_if_one_below_could_not_follow() {
    for write in EVERY_WRITE {
        let mut shared = Shared::with_dana_below();
        let document = served_in(&shared.case.document_in(&shared.sub), &shared.sub);
        let server = shared.server(&document).knowing_nobody();
        let lane = shared.lane_for(&shared.case.world.alice);
        let sent = shared.write(lane, &server, write, 1);
        assert_written(&sent, write, &format!("{write:?}"));
        assert!(rekeys(&sent).is_empty(), "{write:?}: {:?}", sent.steps());
        assert_eq!(asked_for(&sent, FOLDER_READ), 2, "{:?}", sent.steps());
    }
}

/// Dana is in the way in `SUB`. `ROOT` still gets its key once something is written there.
#[test]
fn a_folder_that_one_below_holds_back_gets_its_key_with_a_write_elsewhere() {
    let mut shared = Shared::with_dana_below();
    let server = Server::of(&[&shared.root, &shared.sub], None).knowing_nobody();
    let exec = shared.lane_for(&shared.case.world.alice);
    shared.case.write_note(None, SUB);
    let sent = shared.case.run(exec, &server, |l| {
        for folder in [SUB, SUB, ROOT] {
            // The server keeps every new note, and answers with an error.
            let _ = create_the_note(l, folder);
        }
        Ok(())
    });
    assert_eq!(rekeys(&sent), [REKEY_ROOT], "{:?}", sent.steps());
    assert_eq!(sent.steps().last(), Some(&"/documents"));
}
