//! The server answers for several folders at once. If the group or a signer of one that came
//! along does not verify, the folder that was asked for is read without it.
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use std::cell::Cell;

use serde_json::{Value, json};
use tearleads_client::ports::{HttpRequest, HttpResponse};
use tearleads_core::identity::user_identity_bundle_fingerprint;

use crate::admin::group_commit::GroupCommitChange;
use crate::admin_group_commit_fixtures::{
    ADMINS, Authoring, BOB, CAROL, ORG, Organization, SIGNED_AT, TEAM, no_caller_keys, targets_of,
};
use crate::sync_container_query_helpers::encode_container_query_response;
use crate::sync_container_test_helpers::{DynamicMockHttp, UserActor, authed_mock_client};
use crate::sync_transport_tests::json_resp;

use super::SyncError;
use super::document_link_set_authority_tests::policies_served;
use super::executor_trust::fetch_and_verify_container_projection;
use super::held_people_fixtures::{FOLDER, Person, rekeyed_by, shared_by, two_danas};
use super::invented_signer_tests::{Group, two_bobs};
use super::mutations::ContainerShareRecipient;
use super::projections_wire::{HeldProjectionCitations, to_served_access_manifest_bundle};
use super::step_projection::FetchVerifiedProjectionStep;
use super::step_recipient_refresh_fixtures::{CLOCK, Folder, policy_answer, remove, team_of};
use super::step_recipient_refresh_identity_tests::{Here, introduce_signer, root_key_of};
use super::step_repair_stale_tests::lane_of;

const OTHER: &str = "ctr-other";
const ORIGIN: &str = "https://api.tearleads.test";

/// What the server gets wrong about the other folder.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Fault {
    Nothing,
    /// The group that it is shared with has another name than the one that was signed.
    Group,
    /// The server does not give out the group.
    NoGroup,
    /// Dana changed it, and her devices are somebody else's.
    Devices,
    /// Nobody answers for the group.
    Offline,
}

struct Server {
    group: Group,
    bob: UserActor,
    danas: [Person; 2],
    /// The folder that is asked for, and the other one.
    folders: [Value; 2],
    queries: Cell<usize>,
}

impl Server {
    /// Alice made both folders. The other one is shared with her group or with Dana.
    fn new(here: &mut Here, fault: Fault) -> Self {
        let [bob, _] = two_bobs();
        let danas = two_danas(ORG);
        let group = here.group_with(&bob);
        let dana = &danas[0].actor;
        let other = if fault == Fault::Devices {
            let shared = shared_by(&here.alice, OTHER, dana);
            rekeyed_by(dana, &shared, [&here.alice, dana])
        } else {
            group.folder(OTHER, &here.alice)
        };
        Self {
            folders: [here.folder_shared_with(dana), other],
            group,
            bob,
            danas,
            queries: Cell::new(0),
        }
    }

    fn answer(&self, fault: Fault, request: &HttpRequest) -> HttpResponse {
        let is_policy = request
            .url
            .contains(&format!("/principals/group/{TEAM}/policy"));
        match fault {
            Fault::NoGroup if is_policy => {
                return json_resp(403, &json!({ "error": "not for you" }));
            }
            Fault::Offline if is_policy => return json_resp(503, &json!({ "error": "later" })),
            Fault::Group if is_policy => {
                let honest = self.group.answer(&self.bob, request).unwrap();
                let mut policy: Value = serde_json::from_slice(&honest.body).unwrap();
                policy["currentPayload"]["ciphertext"] = json!("another name");
                return json_resp(200, &policy);
            }
            _ => {}
        }
        let is_wrong = fault == Fault::Devices && request.url.contains("/auth/device-states/");
        let known = self.danas[usize::from(is_wrong)].introduce(request);
        let known = known.or_else(|| self.group.answer(&self.bob, request));
        known.unwrap_or_else(|| {
            self.queries.set(self.queries.get() + 1);
            let body: Value = serde_json::from_slice(&request.body).unwrap();
            let ids = body["containerIds"].as_array().unwrap();
            let wanted = self
                .folders
                .iter()
                .filter(|it| ids.contains(&it["containerId"]));
            encode_container_query_response(&Vec::from_iter(wanted))
        })
    }

    /// Reads the folders `ids` in one request. Returns the number of requests as well.
    fn read(
        &self,
        here: &mut Here,
        ids: [&str; 2],
        fault: Fault,
    ) -> (Result<(), SyncError>, usize) {
        self.queries.set(0);
        let extras = Vec::from_iter(
            ids[1..]
                .iter()
                .filter(|it| !it.is_empty())
                .map(ToString::to_string),
        );
        let step = FetchVerifiedProjectionStep::container_batch(ids[0], extras);
        let read = here.read_while(step, None, |request| self.answer(fault, request));
        (read, self.queries.get())
    }
}

#[test]
fn a_folder_whose_group_or_signer_does_not_verify_is_left_out() {
    for fault in [Fault::Group, Fault::NoGroup, Fault::Devices] {
        let here = &mut Here::new();
        let server = Server::new(here, fault);
        let (read, queries) = server.read(here, [FOLDER, OTHER], fault);
        assert!(read.is_ok(), "{fault:?}: {read:?}");
        assert_eq!(queries, 2, "{fault:?}");
        assert!(!here.keeps_folder(OTHER), "{fault:?}");

        // It is refused as long as the server does not answer for it, and then it is read.
        let (read, _) = server.read(here, [OTHER, FOLDER], fault);
        assert!(read.is_err(), "{fault:?}");
        let (read, queries) = server.read(here, [FOLDER, OTHER], Fault::Nothing);
        assert!(read.is_ok(), "{fault:?}: {read:?}");
        assert_eq!(queries, 1, "{fault:?}");
        assert!(here.keeps_folder(OTHER), "{fault:?}");
    }
}

/// The fault is not that of a folder, so asking for fewer does not help.
#[test]
fn a_server_that_is_down_is_not_asked_again() {
    let here = &mut Here::new();
    let server = Server::new(here, Fault::Offline);
    let (read, queries) = server.read(here, [FOLDER, OTHER], Fault::Offline);
    assert!(
        matches!(read, Err(SyncError::HttpStatus { status: 503, .. })),
        "{read:?}"
    );
    assert_eq!(queries, 1);
}

#[test]
fn a_refused_folder_that_was_asked_for_stays_refused() {
    let here = &mut Here::new();
    let server = Server::new(here, Fault::Group);
    let (read, _) = server.read(here, [OTHER, FOLDER], Fault::Group);
    assert!(matches!(read, Err(SyncError::Keying(_))), "{read:?}");
    let incidents = here.incidents();
    assert_eq!(incidents.len(), 1, "{incidents:?}");
    assert_eq!(incidents[0].1.as_deref(), Some(TEAM), "{incidents:?}");
}

/// Reads `folder` on a device that has a part of it already. The server leaves that part out
/// of its answer, and says `status` once if it is asked for `path`.
fn read_after_failure(
    here: &mut Here,
    folder: &Value,
    (path, status): (&str, u16),
    says: impl Fn(&HttpRequest) -> Option<HttpResponse>,
) -> Result<(), SyncError> {
    let part = &folder["path"][0];
    let hash = part["manifestHash"].as_str().unwrap();
    let mut held = HeldProjectionCitations::default();
    held.insert_served_bundle(to_served_access_manifest_bundle(part).unwrap());

    let (queries, failed) = (Cell::new((0, 0)), Cell::new(false));
    let mut http = DynamicMockHttp::new(|request: &HttpRequest| {
        if request.url.contains(path) && !failed.replace(true) {
            return json_resp(status, &json!({ "error": "not now" }));
        }
        if let Some(answer) = says(request) {
            return answer;
        }
        let answer = encode_container_query_response(&[folder]);
        let asked: Value = serde_json::from_slice(&request.body).unwrap();
        let (in_part, in_full) = queries.get();
        if asked.get("knownCitations").is_none() {
            queries.set((in_part, in_full + 1));
            return answer;
        }
        queries.set((in_part + 1, in_full));
        let mut answer: Value = serde_json::from_slice(&answer.body).unwrap();
        let _ = answer["bundles"].as_object_mut().unwrap().remove(hash);
        answer["omittedBundles"] = json!([hash]);
        json_resp(200, &answer)
    });
    let read = fetch_and_verify_container_projection(
        &mut here.lane,
        &mut here.org.storage,
        &mut authed_mock_client(&mut http, &CLOCK),
        &mut held,
        FOLDER,
        SIGNED_AT,
    );
    assert_eq!((queries.get(), failed.get()), ((1, 1), true), "{path}");
    read.map(drop)
}

/// Dana changed the folder, and the server does not find her at first.
#[test]
fn a_signer_of_a_folder_is_asked_for_again_with_the_folder() {
    let mut here = Here::new();
    let [dana, _] = two_danas(ORG);
    let folder = here.folder_shared_with(&dana.actor);
    let folder = rekeyed_by(&dana.actor, &folder, [&here.alice, &dana.actor]);
    let failure = ("/auth/user-identity/", 404);
    let read = read_after_failure(&mut here, &folder, failure, |it| dana.introduce(it));
    assert_eq!(here.incidents(), []);
    assert!(read.is_ok(), "{read:?}");
    assert_eq!(here.stored_key(dana.id()), Some(root_key_of(&dana.who)));
}

/// Bob changed the group that the folder is shared with, and the server cannot say for a
/// moment who he is.
#[test]
fn a_signer_of_a_group_is_asked_for_again_with_the_folder() {
    let mut org = Organization::new();
    let bob = org.bob.actor();
    let bob_addition = GroupCommitChange::AddUser {
        user_id: BOB.to_owned(),
        identity_bundle_fingerprint: user_identity_bundle_fingerprint(
            ORIGIN,
            BOB,
            &bob.author.signer_public_key,
            &bob.target.public_key,
        ),
    };
    let create = GroupCommitChange::Create {
        payload_ciphertext: "sealed-name".to_owned(),
    };
    for (step, group, change) in [
        ("create", TEAM, create),
        ("add-alice", TEAM, org.alice.addition()),
        ("add-carol", TEAM, org.carol.addition()),
        ("add-bob", ADMINS, bob_addition),
    ] {
        let commit = org.author(step, group, &change).unwrap();
        org.apply(&commit);
    }
    let targets = targets_of(&[&org.alice, &org.bob, &org.carol]);
    let commit = org.author_as("remove", TEAM, &remove(CAROL), |org| Authoring {
        signer: &org.bob,
        targets,
        caller_keys: no_caller_keys(),
    });
    org.apply(&commit.unwrap());
    let (policy, served) = (team_of(&mut org), policies_served(&mut org));
    let alice = org.alice.actor();
    let recipient = ContainerShareRecipient::Group {
        policy: &policy,
        access_level: "write",
    };
    let folder = Folder::new(&alice, &recipient, FOLDER).current;

    for path in ["/auth/user-identity/", "/auth/device-states/"] {
        let mut lane = lane_of(&alice);
        lane.register_user_target(alice.target.clone());
        let mut here = Here {
            org: Organization::new(),
            alice: org.alice.actor(),
            lane,
        };
        let failure = (&*format!("{path}{BOB}"), 503);
        let read = read_after_failure(&mut here, &folder, failure, |request| {
            policy_answer(&served, request).or_else(|| introduce_signer(&bob, request))
        });
        assert_eq!(here.incidents(), [], "{path}");
        assert!(read.is_ok(), "{path}: {read:?}");
        assert!(here.stored_key(BOB).is_some(), "{path}");
    }
}
