//! A change to a group leaves a folder out only if the server shows who deleted it, and
//! if nothing else the server says contradicts that.
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use serde_json::{Value, json};
use tearleads_client::ports::{HttpRequest, HttpResponse};
use tearleads_client::repos::containers::get_container;
use tearleads_core::canonical::StringSet;
use tearleads_sqlite::NativeSqliteConnection;

use crate::admin::granted_folders::query_folders_to_rewrite;
use crate::sync::SyncError;
use crate::sync::projections_wire::HeldProjectionCitations;
use crate::sync::tests::sync_container_query_helpers::encode_container_query_response;
use crate::sync::tests::sync_container_stale_projection_helpers::folder_in;
use crate::sync::tests::sync_container_test_helpers::{
    DynamicMockHttp, SplitMixRng, UserActor, authed_mock_client, make_root_plan,
};
use crate::sync::tests::sync_folder_deletion_helpers::{deletion_result, sign_deletion};
use crate::test_support::{FixedClock, TempTestDir, TestRng, open_chacha_db, seed_container};

const ORG: &str = "org-1";

/// What the server says of one folder that it does not serve.
type Failure = (u16, Option<&'static str>);
const DELETED: Failure = (404, Some("container_not_found"));

/// Folders in Alice's root, and what the server has of them.
struct Folders {
    db: NativeSqliteConnection,
    root: Value,
    kept: Value,
    in_gone: Value,
    /// The proof that the server has of the deletion of "gone".
    proof: Option<Value>,
    _dir: TempTestDir,
}

impl Folders {
    fn new() -> Self {
        let dir = TempTestDir::new("granted-folders");
        let db = open_chacha_db(&dir, "client.db", 6);
        let alice = UserActor::new(&mut TestRng(3), ORG, "alice", "dev-a");
        let root = make_root_plan(&mut TestRng(5), ORG, "root", &alice).writer_projection;
        let mut rng = SplitMixRng(7);
        let gone = folder_in(&mut rng, &root, "gone", &alice);
        Self {
            db,
            kept: folder_in(&mut rng, &root, "kept", &alice),
            in_gone: folder_in(&mut rng, &gone, "in-gone", &alice),
            proof: Some(sign_deletion(&mut rng, &gone, &alice.author)),
            root,
            _dir: dir,
        }
    }

    /// Asks for `ids`, of which `granted` may be deleted. The server has the folders
    /// `served`, and answers `failure` for any other. Returns the folders that the
    /// change rewrites, and every folder the server was asked for.
    fn query(
        &mut self,
        ids: &[&str],
        granted: &[&str],
        served: &[&Value],
        failure: Failure,
    ) -> (Result<Vec<String>, SyncError>, Vec<String>) {
        let mut asked = Vec::new();
        let proof = self.proof.as_ref();
        let mut http = DynamicMockHttp::new(|request: &HttpRequest| {
            let body: Value = serde_json::from_slice(&request.body).unwrap();
            let ids: Vec<String> = serde_json::from_value(body["containerIds"].clone()).unwrap();
            asked.extend(ids.clone());
            let proof = proof.filter(|_| body["includeDeletionProofs"] == true);
            answer(&ids, served, failure, proof)
        });
        let ids: Vec<String> = ids.iter().map(|&id| id.to_owned()).collect();
        let granted: StringSet = granted.iter().map(|&id| id.to_owned()).collect();
        let clock = FixedClock(2_000);
        let found = query_folders_to_rewrite(
            &mut self.db,
            &mut authed_mock_client(&mut http, &clock),
            &mut HeldProjectionCitations::default(),
            &ids,
            &granted,
        );
        let found = found.map(|folders| folders.served.into_iter().map(|(id, _)| id).collect());
        (found, asked)
    }
}

fn answer(
    ids: &[String],
    served: &[&Value],
    (status, code): Failure,
    proof: Option<&Value>,
) -> HttpResponse {
    let there = |id: &String| served.iter().find(|folder| folder["containerId"] == **id);
    let found: Vec<&Value> = ids.iter().filter_map(there).copied().collect();
    let mut response = encode_container_query_response(&found);
    let mut body: Value = serde_json::from_slice(&response.body).unwrap();
    for id in ids.iter().filter(|id| there(id).is_none()) {
        let mut failure = json!({ "status": status, "error": "not served" });
        if let Some(code) = code {
            failure["code"] = json!(code);
        }
        let mut result = json!({ "containerId": id, "failure": failure });
        if let Some(proof) = proof.filter(|proof| proof["containerId"] == **id) {
            let bundles = body["bundles"].as_object_mut().unwrap();
            result["deletion"] = deletion_result(proof, bundles)["deletion"].take();
            body["policyEvidenceByOrganization"][ORG] = proof["policyEvidence"].clone();
        }
        body["results"].as_array_mut().unwrap().push(result);
    }
    response.body = serde_json::to_vec(&body).unwrap();
    response
}

fn assert_contradiction(found: Result<Vec<String>, SyncError>) {
    let Err(SyncError::Protocol(message)) = found else {
        panic!("not refused: {found:?}");
    };
    let expected = "folder gone was deleted, but still has a folder in it";
    assert!(message.contains(expected), "{message}");
}

#[test]
fn a_granted_folder_that_was_deleted_is_left_out() {
    let mut folders = Folders::new();
    let kept = folders.kept.clone();
    let ids = ["gone", "kept"];
    let (found, asked) = folders.query(&ids, &ids, &[&kept], DELETED);
    assert_eq!(found.unwrap(), ["kept"]);
    assert_eq!(asked, ids);

    // Every folder of the group may be gone.
    let (found, _) = folders.query(&["gone"], &["gone"], &[], DELETED);
    assert_eq!(found.unwrap(), [""; 0]);
}

/// It may still be there, and whoever left the group would keep its key.
#[test]
fn a_folder_that_is_only_said_to_be_deleted_stops_the_change() {
    let mut folders = Folders::new();
    folders.proof = None;
    let kept = folders.kept.clone();
    let ids = ["gone", "kept"];
    let (found, _) = folders.query(&ids, &ids, &[&kept], DELETED);
    let Err(SyncError::Protocol(message)) = found else {
        panic!("not refused: {found:?}");
    };
    assert!(
        message.contains("does not show who deleted it"),
        "{message}"
    );
}

/// Not even with a proof: the server says that it is there.
#[test]
fn any_other_answer_stops_the_change() {
    let mut folders = Folders::new();
    for failure in [
        (404, None),
        (404, Some("not_found")),
        (403, Some("container_not_found")),
        (403, Some("forbidden")),
        (409, Some("container_not_found")),
    ] {
        let (found, _) = folders.query(&["gone"], &["gone"], &[], failure);
        let Err(SyncError::HttpStatus(http)) = found else {
            panic!("{failure:?}: {found:?}");
        };
        assert_eq!((http.status, http.code.as_deref()), failure);
    }
}

/// Such as the folder that the change is about.
#[test]
fn a_folder_that_no_verified_policy_grants_is_not_left_out() {
    let mut folders = Folders::new();
    let (found, _) = folders.query(&["gone", "kept"], &["kept"], &[], DELETED);
    let status = match found {
        Err(SyncError::HttpStatus(http)) => http.status,
        other => panic!("{other:?}"),
    };
    assert_eq!(status, 404);
}

/// The server deletes only empty folders.
#[test]
fn a_folder_that_the_change_rewrites_proves_that_the_one_around_it_is_there() {
    let mut folders = Folders::new();
    let in_gone = folders.in_gone.clone();
    let ids = ["gone", "in-gone"];
    let (found, _) = folders.query(&ids, &ids, &[&in_gone], DELETED);
    assert_contradiction(found);
}

#[test]
fn a_folder_that_this_device_lists_in_a_deleted_one_is_asked_for() {
    let mut folders = Folders::new();
    for (id, parent) in [
        ("gone", None),
        ("middle", Some("gone")),
        ("in-gone", Some("middle")),
    ] {
        seed_container(&mut folders.db, id, ORG, parent, false);
    }
    let (root, in_gone) = (folders.root.clone(), folders.in_gone.clone());
    let alice = UserActor::new(&mut TestRng(3), ORG, "alice", "dev-a");
    let moved = folder_in(&mut SplitMixRng(8), &root, "in-gone", &alice);

    let (found, asked) = folders.query(&["gone"], &["gone"], &[&in_gone], DELETED);
    assert_contradiction(found);
    assert_eq!(asked, ["gone", "in-gone", "middle"]);
    // This device may be behind: somebody has moved the folder, or deleted it too.
    for served in [&[&moved][..], &[]] {
        let (found, _) = folders.query(&["gone"], &["gone"], served, DELETED);
        assert_eq!(found.unwrap(), [""; 0]);
    }
    // Nothing on this device goes because of what the server said.
    for id in ["gone", "middle", "in-gone"] {
        assert!(
            get_container(&mut folders.db, id).unwrap().is_some(),
            "{id}"
        );
    }
}

/// Leaving a folder out of the response altogether is not the same as reporting it deleted.
#[test]
fn an_omitted_folder_stops_the_change() {
    let mut folders = Folders::new();
    let kept = folders.kept.clone();
    let mut http =
        DynamicMockHttp::new(|_: &HttpRequest| encode_container_query_response(&[&kept]));
    let ids = vec!["gone".to_owned(), "kept".to_owned()];
    let granted: StringSet = ids.iter().cloned().collect();
    let clock = FixedClock(2_000);
    let err = query_folders_to_rewrite(
        &mut folders.db,
        &mut authed_mock_client(&mut http, &clock),
        &mut HeldProjectionCitations::default(),
        &ids,
        &granted,
    )
    .unwrap_err();
    let SyncError::Protocol(message) = err else {
        panic!("expected protocol error, got {err:?}");
    };
    assert!(message.contains("omitted"), "{message}");
}
