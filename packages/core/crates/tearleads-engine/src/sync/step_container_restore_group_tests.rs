//! A folder that comes back through a group, whose newer state the folder does
//! not cite: nobody signs the folder again when somebody joins the group.
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use std::collections::BTreeMap;

use serde_json::{Value, json};
use tearleads_client::ports::{HttpRequest, HttpResponse};
use tearleads_client::repos::containers::get_container;
use tearleads_client::repos::incidents::list_security_incidents;
use tearleads_core::canonical::StringMap;
use tearleads_sqlite::NativeSqliteConnection;

use crate::admin::group_commit::GroupCommitChange;
use crate::admin_group_commit_fixtures::{ADMINS, BOB, Organization, SIGNED_AT, TEAM};
use crate::sync_container_test_helpers::{DynamicMockHttp, UserActor, authed_mock_client};
use crate::sync_transport_tests::json_resp;
use crate::test_support::FixedClock;

use super::executor_trust::fetch_and_verify_container_projection;
use super::mutations::{ContainerShareRecipient, GroupPrincipalPolicyRef};
use super::projections_wire::HeldProjectionCitations;
use super::step_container_restore_fixtures::{Answer, Device, FOLDER_QUERY, Run, folder_answer};
use super::step_recipient_refresh_fixtures::{Folder, policy_answer, remove, team_of};

/// Bob is in the group, was removed from it, and is in it again.
const JOINED: usize = 0;
const REMOVED: usize = 1;
const REJOINED: usize = 2;

/// Alice's organization with a group that Bob left and joined again, and Bob's
/// device, which has read the group without him.
struct Rejoined {
    alice: UserActor,
    states: Vec<GroupPrincipalPolicyRef>,
    served: Vec<StringMap<Value>>,
    device: Device,
    /// Keeps the directory of the device's database.
    org: Organization,
}

impl Rejoined {
    fn new() -> Self {
        let mut states = Vec::new();
        let mut served = Vec::new();
        let mut at_removal = None;
        for last in [JOINED, REMOVED, REJOINED] {
            let mut org = Organization::new();
            let create = GroupCommitChange::Create {
                payload_ciphertext: "sealed-name".to_owned(),
            };
            let changes = [
                ("create", create),
                ("add-bob", org.bob.addition()),
                ("remove-bob", remove(BOB)),
                ("add-bob-again", org.bob.addition()),
            ];
            for (step, change) in changes.into_iter().take(last + 2) {
                let commit = org.author(step, TEAM, &change).unwrap();
                org.apply(&commit);
            }
            states.push(team_of(&mut org));
            served.push(StringMap::from(
                [ADMINS, TEAM].map(|id| (id.to_owned(), org.served_group(id))),
            ));
            if last == REMOVED {
                at_removal = Some(org);
            }
        }
        // The device also holds the group's policy of that time, as a page stores it.
        let mut org = at_removal.unwrap();
        let alice = org.alice.actor();
        let empty = NativeSqliteConnection::open_memory().unwrap();
        let db = std::mem::replace(&mut org.storage, empty);
        let device = Device::new(db, &org.bob.actor(), &alice);
        let mut it = Self {
            alice,
            states,
            served,
            device,
            org,
        };
        it.read_group_without_bob();
        it
    }

    fn folder(&self, id: &str, cites: usize) -> Value {
        let recipient = ContainerShareRecipient::Group {
            policy: &self.states[cites],
            access_level: "write",
        };
        Folder::new(&self.alice, &recipient, id).current
    }

    fn read_group_without_bob(&mut self) {
        let folders = BTreeMap::from([(
            "ctr-known".to_owned(),
            Answer::Ok(self.folder("ctr-known", REMOVED)),
        )]);
        let groups = &self.served[REMOVED];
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
        assert!(!self.device_counts_bob_in());
    }

    /// Whether the group has Bob in the state that his device holds.
    fn device_counts_bob_in(&self) -> bool {
        let held = self.device.lane.group_policies().get(TEAM).unwrap();
        held.member_user_ids.iter().any(|id| id == BOB)
    }

    /// Lists `ctr-team` again and runs the lane against a server that answers
    /// with `group` for the group.
    fn run(&mut self, cites: usize, group: impl Fn(&HttpRequest) -> HttpResponse) -> Run {
        let folder = self.folder("ctr-team", cites);
        let folders = BTreeMap::from([("ctr-team".to_owned(), Answer::Ok(folder))]);
        self.device.remove(&["ctr-team"]);
        let row = self.device.row("ctr-team", "ctr-team-parent");
        let _ = self.device.list(&[row]);
        self.device.run(|request| {
            if request.url.ends_with(FOLDER_QUERY) {
                folder_answer(&folders, request)
            } else {
                group(request)
            }
        })
    }

    fn run_with(&mut self, cites: usize, state: usize) -> Run {
        let groups = self.served[state].clone();
        self.run(cites, |request| policy_answer(&groups, request).unwrap())
    }
}

fn group_reads(run: &Run) -> usize {
    let path = format!("/principals/group/{TEAM}/policy");
    run.requests
        .iter()
        .filter(|request| request.url.contains(&path))
        .count()
}

/// The device holds the state that the folder cites, so without asking again it
/// would never hear that Bob is back.
#[test]
fn a_folder_comes_back_through_a_group_that_took_the_user_in_again() {
    for cites in [JOINED, REMOVED] {
        let mut it = Rejoined::new();
        let run = it.run_with(cites, REJOINED);
        assert!(run.outcome.shown, "{cites}: {:?}", run.outcome.retry);
        assert!(group_reads(&run) >= 1, "{cites}");
        let shown = get_container(&mut it.device.db, "ctr-team").unwrap();
        assert_eq!(shown.unwrap().effective_access_level, "write");
    }
}

#[test]
fn a_group_without_the_user_keeps_the_folder_hidden() {
    let mut it = Rejoined::new();
    let run = it.run_with(REMOVED, REMOVED);
    assert_eq!(group_reads(&run), 1);
    assert!(run.outcome.turned_down && !run.outcome.shown);
    assert!(!it.device.shows("ctr-team"));
    // It is settled, and a later listing asks again.
    assert_eq!(it.device.tries(), []);
}

/// The forced read skips the stored copy of the group, but not what this device
/// knows about its version.
#[test]
fn a_group_state_older_than_the_known_one_is_refused() {
    for cites in [JOINED, REMOVED] {
        let mut it = Rejoined::new();
        let run = it.run_with(cites, JOINED);
        assert!(!run.outcome.shown, "{cites}");
        assert!(!it.device.shows("ctr-team"), "{cites}");
        assert!(
            run.outcome.turned_down && run.outcome.retry.is_some(),
            "{cites}"
        );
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
        assert!(!run.outcome.shown && !run.outcome.turned_down, "{status}");
        assert!(run.outcome.retry.is_some(), "{status}");
        assert_eq!(it.device.tries(), [("ctr-team".to_owned(), 0)], "{status}");
        let incidents = list_security_incidents(&mut it.device.db, 10).unwrap();
        assert!(incidents.is_empty(), "{status}: {incidents:?}");

        // The folder comes back without another listing.
        let folder = it.folder("ctr-team", REMOVED);
        let folders = BTreeMap::from([("ctr-team".to_owned(), Answer::Ok(folder))]);
        let groups = it.served[REJOINED].clone();
        let run = it.device.run(|request| {
            policy_answer(&groups, request).unwrap_or_else(|| folder_answer(&folders, request))
        });
        assert!(run.outcome.shown, "{status}: {:?}", run.outcome.retry);
    }
}

/// One folder waits for its group while another comes back in the same run.
#[test]
fn a_group_that_cannot_be_read_holds_up_no_other_folder() {
    let mut it = Rejoined::new();
    let bob = it.org.bob.actor();
    let direct = Folder::new(
        &it.alice,
        &ContainerShareRecipient::User {
            target: &bob.target,
            access_level: "read",
        },
        "ctr-zoe",
    )
    .current;
    let folders = BTreeMap::from([
        (
            "ctr-team".to_owned(),
            Answer::Ok(it.folder("ctr-team", REMOVED)),
        ),
        ("ctr-zoe".to_owned(), Answer::Ok(direct)),
    ]);
    it.device.remove(&["ctr-team", "ctr-zoe"]);
    let rows = ["ctr-team", "ctr-zoe"].map(|id| it.device.row(id, &format!("{id}-parent")));
    let _ = it.device.list(&rows);
    let run = it.device.run(|request| {
        if request.url.ends_with(FOLDER_QUERY) {
            folder_answer(&folders, request)
        } else {
            json_resp(503, &json!({ "error": "later" }))
        }
    });
    assert!(it.device.shows("ctr-zoe"), "{:?}", run.outcome.retry);
    assert!(!it.device.shows("ctr-team"));
    assert_eq!(it.device.tries(), [("ctr-team".to_owned(), 0)]);
}
