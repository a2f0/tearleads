//! A folder that comes back through a group, whose newer state the folder does
//! not cite: nobody signs the folder again when somebody joins the group.
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use std::collections::BTreeMap;

use serde_json::{Value, json};
use tearleads_client::ports::{HttpRequest, HttpResponse, SqlQuery, SqlValue, StoragePort};
use tearleads_client::repos::containers::get_container;
use tearleads_client::repos::incidents::list_security_incidents;
use tearleads_core::canonical::StringMap;
use tearleads_sqlite::NativeSqliteConnection;

use crate::admin::group_commit::GroupCommitChange;
use crate::admin::tests::admin_group_commit_fixtures::{
    ADMINS, BOB, ORG, Organization, SIGNED_AT, TEAM,
};
use crate::sync::tests::sync_container_query_helpers::share_container_to;
use crate::sync::tests::sync_container_test_helpers::{
    DynamicMockHttp, SplitMixRng, UserActor, authed_mock_client,
};
use crate::sync::tests::sync_transport_tests::json_resp;
use crate::test_support::FixedClock;

use super::step_container_restore_fixtures::{Answer, Device, FOLDER_QUERY, Run, folder_answer};
use crate::sync::executor_trust::fetch_and_verify_container_projection;
use crate::sync::mutations::{ContainerShareRecipient, GroupPrincipalPolicyRef};
use crate::sync::projections_wire::HeldProjectionCitations;
use crate::sync::step_recipient_refresh_fixtures::{Folder, group_of, policy_answer, remove};

/// Bob is in the group, was removed from it, and is in it again.
const JOINED: usize = 0;
const REMOVED: usize = 1;
const REJOINED: usize = 2;

/// Alice's organization with a group that Bob left and joined again, and Bob's
/// device, which has read the group without him.
struct Rejoined {
    group: &'static str,
    alice: UserActor,
    states: Vec<GroupPrincipalPolicyRef>,
    served: Vec<StringMap<Value>>,
    device: Device,
    /// Keeps the directory of the device's database.
    org: Organization,
}

impl Rejoined {
    fn new() -> Self {
        Self::in_group(TEAM)
    }

    fn in_group(group: &'static str) -> Self {
        Self::knowing(group, REMOVED)
    }

    /// With a device that has read `group` in the state `known`, and none since.
    fn knowing(group: &'static str, known: usize) -> Self {
        let mut states = Vec::new();
        let mut served = Vec::new();
        let mut at_known = None;
        for last in [JOINED, REMOVED, REJOINED] {
            let mut org = Organization::new();
            let create = GroupCommitChange::Create {
                payload_ciphertext: "sealed-name".to_owned(),
            };
            let changes = [
                ("create", TEAM, create),
                ("add-bob", group, org.bob.addition()),
                ("remove-bob", group, remove(BOB)),
                ("add-bob-again", group, org.bob.addition()),
            ];
            for (step, changed, change) in changes.into_iter().take(last + 2) {
                let commit = org.author(step, changed, &change).unwrap();
                org.apply(&commit);
            }
            states.push(group_of(&mut org, group));
            served.push(StringMap::from([
                (ORG.to_owned(), org.served("organization", ORG)),
                (ADMINS.to_owned(), org.served_group(ADMINS)),
                (TEAM.to_owned(), org.served_group(TEAM)),
            ]));
            if last == known {
                at_known = Some(org);
            }
        }
        // The device also holds the group's policy of that time, as a page stores it.
        let mut org = at_known.unwrap();
        let alice = org.alice.actor();
        let empty = NativeSqliteConnection::open_memory().unwrap();
        let db = std::mem::replace(&mut org.storage, empty);
        let device = Device::new(db, &org.bob.actor(), &alice);
        let mut it = Self {
            group,
            alice,
            states,
            served,
            device,
            org,
        };
        it.read_group(known);
        it
    }

    /// Stores the group's keys as the server hands them out. Only in this form does a
    /// stored copy verify on its own, and only that of Admins, which has no other group
    /// above it. The app stores the bare list, so it always asks.
    fn store_group_as_served(&mut self, state: usize) {
        let served = &self.served[state].get(self.group).unwrap()["currentMemberEnvelopes"];
        let _ = self
            .device
            .db
            .exec(&SqlQuery {
                sql: r#"UPDATE "principal_policy_bundles"
                        SET current_member_envelopes_json = ?1 WHERE principal_id = ?2"#
                    .to_owned(),
                bindings: vec![
                    SqlValue::Text(served.to_string()),
                    SqlValue::Text(self.group.to_owned()),
                ],
            })
            .unwrap();
    }

    fn folder(&self, id: &str, cites: usize) -> Value {
        let recipient = ContainerShareRecipient::Group {
            policy: &self.states[cites],
            access_level: "write",
        };
        Folder::new(&self.alice, &recipient, id).current
    }

    /// A folder that names Bob as a reader and gives the group "write".
    fn folder_for_both(&self, id: &str, cites: usize) -> Value {
        let bob = self.org.bob.actor();
        let by_name = ContainerShareRecipient::User {
            target: &bob.target,
            access_level: "read",
        };
        let group = ContainerShareRecipient::Group {
            policy: &self.states[cites],
            access_level: "write",
        };
        let folder = Folder::new(&self.alice, &by_name, id).current;
        let rng = &mut SplitMixRng(8);
        share_container_to(rng, &folder, &self.alice, &group, SIGNED_AT).0
    }

    fn read_group(&mut self, state: usize) {
        let folders = BTreeMap::from([(
            "ctr-known".to_owned(),
            Answer::Ok(self.folder("ctr-known", state)),
        )]);
        let groups = &self.served[state];
        let mut http = DynamicMockHttp::new(|request: &HttpRequest| {
            policy_answer(groups, request).unwrap_or_else(|| folder_answer(&folders, request))
        });
        let _ = fetch_and_verify_container_projection(
            &mut self.device.lane,
            &mut self.device.db,
            &mut authed_mock_client(&mut http, &FixedClock(2_000)),
            &mut HeldProjectionCitations::default(),
            "ctr-known",
            SIGNED_AT,
        )
        .unwrap();
        assert_eq!(self.device_counts_bob_in(), state != REMOVED);
    }

    /// Whether the group has Bob in the state that his device holds.
    fn device_counts_bob_in(&self) -> bool {
        let held = self.device.lane.group_policies().get(self.group).unwrap();
        held.member_user_ids.iter().any(|id| id == BOB)
    }

    /// Lists `ctr-team` again and runs the lane against a server that answers
    /// with `group` for the group.
    fn run(&mut self, cites: usize, group: impl Fn(&HttpRequest) -> HttpResponse) -> Run {
        let folders = self.listed(&["ctr-team"], cites);
        self.run_folders(&folders, group)
    }

    /// Removes each of `ids` and lists it again. Returns what the server says
    /// about them.
    fn listed(&mut self, ids: &[&str], cites: usize) -> BTreeMap<String, Answer> {
        self.device.remove(ids);
        let rows: Vec<_> = ids
            .iter()
            .map(|id| self.device.row(id, &format!("{id}-parent")))
            .collect();
        let _ = self.device.list(&rows);
        ids.iter()
            .map(|id| ((*id).to_owned(), Answer::Ok(self.folder(id, cites))))
            .collect()
    }

    fn run_folders(
        &mut self,
        folders: &BTreeMap<String, Answer>,
        group: impl Fn(&HttpRequest) -> HttpResponse,
    ) -> Run {
        self.device.run(|request| {
            if request.url.ends_with(FOLDER_QUERY) {
                folder_answer(folders, request)
            } else {
                group(request)
            }
        })
    }

    fn run_with(&mut self, cites: usize, state: usize) -> Run {
        let groups = self.groups_at(state);
        self.run(cites, |request| groups(request).unwrap())
    }

    /// What the server says about groups while `state` is the current one. It
    /// keeps the group's key as each earlier state handed it to the members.
    fn groups_at(&self, state: usize) -> impl Fn(&HttpRequest) -> Option<HttpResponse> + use<> {
        let current = self.served[state].clone();
        let earlier: BTreeMap<String, Value> = self
            .states
            .iter()
            .zip(&self.served)
            .map(|(head, served)| {
                let envelopes = &served.get(self.group).unwrap()["currentMemberEnvelopes"];
                (head.state_hash.clone(), envelopes.clone())
            })
            .collect();
        move |request| match request.url.split_once("/member-envelopes?stateHash=") {
            Some((_, state_hash)) => Some(json_resp(200, &earlier[state_hash])),
            None => policy_answer(&current, request),
        }
    }
}

fn group_reads(run: &Run, group: &str) -> usize {
    let path = format!("/principals/group/{group}/policy");
    run.requests
        .iter()
        .filter(|request| request.url.contains(&path))
        .count()
}

/// The device holds the state that the folder cites, so without asking again it
/// would never hear that Bob is back, even if the stored copy were good on its own.
#[test]
fn a_folder_comes_back_through_a_group_that_took_the_user_in_again() {
    for group in [TEAM, ADMINS] {
        for cites in [JOINED, REMOVED] {
            let mut it = Rejoined::in_group(group);
            it.store_group_as_served(REMOVED);
            let run = it.run_with(cites, REJOINED);
            let case = format!("{group} {cites}: {:?}", run.outcome.retry);
            assert!(run.shown(), "{case}");
            assert!(group_reads(&run, group) >= 1, "{case}");
            let shown = get_container(&mut it.device.db, "ctr-team").unwrap();
            assert_eq!(shown.unwrap().effective_access_level, "write", "{case}");
        }
    }
}

/// Bob was removed from the group and his device has not heard of it. It still
/// holds the state with him in it, which the folder cites.
#[test]
fn a_group_that_has_removed_the_user_since_gives_no_access() {
    for by_name in [false, true] {
        let mut it = Rejoined::knowing(TEAM, JOINED);
        let mut folders = it.listed(&["ctr-team"], JOINED);
        if by_name {
            let folder = it.folder_for_both("ctr-team", JOINED);
            let _ = folders.insert("ctr-team".to_owned(), Answer::Ok(folder));
        }
        let groups = it.groups_at(REMOVED);
        let run = it.run_folders(&folders, |request| groups(request).unwrap());
        let case = format!("{by_name}: {:?}", run.outcome.retry);
        assert!(group_reads(&run, TEAM) >= 1, "{case}");
        let shown = get_container(&mut it.device.db, "ctr-team").unwrap();
        let level = shown.map(|folder| folder.effective_access_level);
        assert_eq!(level.as_deref(), by_name.then_some("read"), "{case}");
        assert_eq!(it.device.tries(), [], "{case}");
    }
}

/// The device holds a state of the group with Bob in it, and cannot ask whether it
/// is still the current one. The server's refusal is not signed. So the group gives
/// nothing, every other grant counts, and the question is not settled.
#[test]
fn a_group_that_the_server_refuses_takes_nothing_from_another_grant() {
    for (status, by_name) in [(403, false), (404, false), (403, true), (404, true)] {
        let mut it = Rejoined::knowing(TEAM, JOINED);
        let mut folders = it.listed(&["ctr-team"], JOINED);
        if by_name {
            let folder = it.folder_for_both("ctr-team", JOINED);
            let _ = folders.insert("ctr-team".to_owned(), Answer::Ok(folder));
        }
        let run = it.run_folders(&folders, |_| json_resp(status, &json!({ "error": "no" })));
        let case = format!("{status} {by_name}: {:?}", run.outcome.retry);
        assert_eq!(run.shown(), by_name, "{case}");
        let shown = get_container(&mut it.device.db, "ctr-team").unwrap();
        let level = shown.map(|folder| folder.effective_access_level);
        assert_eq!(level.as_deref(), by_name.then_some("read"), "{case}");
        if !by_name {
            assert!(run.turned_down(), "{case}");
            assert_eq!(it.device.tries(), [("ctr-team".to_owned(), 1)], "{case}");
        }
    }
}

/// One folder cannot be verified without the group, and the other one has Bob's
/// name in it as well. The refusal that the first of them runs into holds for the
/// second, and is the same for both.
#[test]
fn a_refusal_met_by_an_earlier_folder_takes_nothing_from_another_grant() {
    for (by_group, by_both) in [("ctr-a", "ctr-b"), ("ctr-b", "ctr-a")] {
        let mut it = Rejoined::new();
        let mut folders = it.listed(&["ctr-a", "ctr-b"], JOINED);
        let folder = it.folder_for_both(by_both, REMOVED);
        let _ = folders.insert(by_both.to_owned(), Answer::Ok(folder));
        let refusal = |_: &HttpRequest| json_resp(403, &json!({ "error": "no" }));
        let run = it.run_folders(&folders, refusal);
        assert_eq!(group_reads(&run, TEAM), 1, "{by_both}");
        assert_eq!(it.device.tries(), [(by_group.to_owned(), 1)], "{by_both}");
        let shown = get_container(&mut it.device.db, by_both).unwrap();
        assert_eq!(shown.unwrap().effective_access_level, "read", "{by_both}");
    }
}

/// The group is read once for all the folders that it could open.
#[test]
fn a_group_without_the_user_keeps_its_folders_hidden() {
    let mut it = Rejoined::new();
    let ids = ["ctr-a", "ctr-b", "ctr-c"];
    let folders = it.listed(&ids, REMOVED);
    let groups = it.groups_at(REMOVED);
    let run = it.run_folders(&folders, |request| groups(request).unwrap());
    assert_eq!(group_reads(&run, TEAM), 1);
    assert!(run.turned_down() && !run.shown());
    assert!(!ids.iter().any(|id| it.device.shows(id)));
    // They are settled, and a later listing asks again.
    assert_eq!(it.device.tries(), []);
}

/// Most folders of a person share the same few groups. While one of them cannot be
/// read, each run asks for it once, and all the folders wait without losing a try.
#[test]
fn a_group_that_32_folders_share_is_asked_for_once_while_it_cannot_be_read() {
    let ids: Vec<String> = (0..32).map(|n| format!("ctr-{n:02}")).collect();
    let ids: Vec<&str> = ids.iter().map(String::as_str).collect();
    let untouched: Vec<(String, i64)> = ids.iter().map(|id| ((*id).to_owned(), 0)).collect();
    for cites in [JOINED, REMOVED] {
        let mut it = Rejoined::new();
        let folders = it.listed(&ids, cites);
        for _ in 0..6 {
            let run = it.run_folders(&folders, |_| json_resp(503, &json!({ "error": "later" })));
            assert_eq!(run.folders_asked(), std::slice::from_ref(&ids), "{cites}");
            assert_eq!(group_reads(&run, TEAM), 1, "{cites}");
            assert_eq!(run.requests.len(), 2, "{cites}");
            assert!(!run.shown() && !run.turned_down(), "{cites}");
            assert_eq!(it.device.tries(), untouched, "{cites}");
        }
        let groups = it.groups_at(REJOINED);
        let run = it.run_folders(&folders, |request| groups(request).unwrap());
        let retry = &run.outcome.retry;
        let hidden: Vec<&str> = ids
            .iter()
            .copied()
            .filter(|id| !it.device.shows(id))
            .collect();
        assert!(hidden.is_empty(), "{cites}: {hidden:?} {retry:?}");
    }
}

/// The forced read skips the stored copy of the group, but not what this device
/// knows about its version.
#[test]
fn a_group_state_older_than_the_known_one_is_refused() {
    for cites in [JOINED, REMOVED] {
        let mut it = Rejoined::new();
        let run = it.run_with(cites, JOINED);
        assert!(!run.shown(), "{cites}");
        assert!(!it.device.shows("ctr-team"), "{cites}");
        assert!(run.turned_down() && run.outcome.retry.is_some(), "{cites}");
        assert_eq!(it.device.tries(), [("ctr-team".to_owned(), 1)], "{cites}");
        assert!(!it.device_counts_bob_in(), "{cites}");
    }
}

/// A group that cannot be read now says nothing about the user's access.
#[test]
fn a_group_that_cannot_be_read_is_asked_for_again_without_an_incident() {
    for status in [429, 503] {
        let mut it = Rejoined::new();
        let run = it.run(REMOVED, |_| json_resp(status, &json!({ "error": "later" })));
        assert!(!run.shown() && !run.turned_down(), "{status}");
        assert!(run.outcome.retry.is_some(), "{status}");
        assert_eq!(it.device.tries(), [("ctr-team".to_owned(), 0)], "{status}");
        let incidents = list_security_incidents(&mut it.device.db, 10).unwrap();
        assert!(incidents.is_empty(), "{status}: {incidents:?}");

        // The folder comes back without another listing.
        let folder = it.folder("ctr-team", REMOVED);
        let folders = BTreeMap::from([("ctr-team".to_owned(), Answer::Ok(folder))]);
        let groups = it.groups_at(REJOINED);
        let run = it
            .device
            .run(|request| groups(request).unwrap_or_else(|| folder_answer(&folders, request)));
        assert!(run.shown(), "{status}: {:?}", run.outcome.retry);
    }
}

/// One folder waits for its group and one is refused, while two others come back
/// in the same run, whichever comes first in the batch. The group is read for the
/// folder's signatures if the device does not hold the cited state, and otherwise
/// for Bob's access.
#[test]
fn folders_come_back_in_the_same_run_as_one_whose_group_cannot_be_read() {
    for cites in [JOINED, REMOVED] {
        for (waits, refused) in [("ctr-a", "ctr-b"), ("ctr-z", "ctr-y")] {
            let mut it = Rejoined::new();
            let bob = it.org.bob.actor();
            let shared = |id: &str| {
                let recipient = ContainerShareRecipient::User {
                    target: &bob.target,
                    access_level: "read",
                };
                Answer::Ok(Folder::new(&it.alice, &recipient, id).current)
            };
            let folders = BTreeMap::from([
                ("ctr-m".to_owned(), shared("ctr-m")),
                ("ctr-n".to_owned(), shared("ctr-n")),
                (waits.to_owned(), Answer::Ok(it.folder(waits, cites))),
                (refused.to_owned(), Answer::Err(403)),
            ]);
            let ids: Vec<&str> = folders.keys().map(String::as_str).collect();
            it.device.remove(&ids);
            let rows: Vec<_> = ids
                .iter()
                .map(|id| it.device.row(id, &format!("{id}-parent")))
                .collect();
            let _ = it.device.list(&rows);

            let run = it.device.run(|request| {
                if request.url.ends_with(FOLDER_QUERY) {
                    folder_answer(&folders, request)
                } else {
                    json_resp(503, &json!({ "error": "later" }))
                }
            });
            let case = format!("{cites} {waits}: {:?}", run.outcome.retry);
            assert_eq!(run.folders_asked()[0], ids, "{case}");
            assert!(
                it.device.shows("ctr-m") && it.device.shows("ctr-n"),
                "{case}"
            );
            assert!(
                !it.device.shows(waits) && !it.device.shows(refused),
                "{case}"
            );
            // No try is used up by what passes, and the refusal is final.
            assert_eq!(it.device.tries(), [(waits.to_owned(), 0)], "{case}");
        }
    }
}
