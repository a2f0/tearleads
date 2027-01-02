//! One run asks for folders once, and what the answer says about one of them
//! decides about no other.
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use std::collections::BTreeMap;
use tearleads_core::canonical::StringSet;

use serde_json::{Value, json};
use tearleads_client::ports::{HttpRequest, HttpResponse, SqlQuery, StoragePort};
use tearleads_client::repos::RepoError;
use tearleads_client::repos::container_restorations::renew_container_restoration_tries;
use tearleads_client::repos::incidents::list_security_incidents;

use crate::blobs::PureRustBulkCrypto;
use crate::sync::tests::sync_container_stale_projection_helpers::NOW;
use crate::sync::tests::sync_container_test_helpers::{
    DynamicMockHttp, SplitMixRng, authed_mock_client,
};
use crate::sync::tests::sync_transport_tests::json_resp;
use crate::test_support::FixedClock;

use super::step_container_restore::ContainerRestorationStep;
use super::step_container_restore_fixtures::{Answer, FOLDER_QUERY, PARENT, Shared, folder_answer};
use crate::sync::SyncError;
use crate::sync::step_http::run_step_machine_blocking;
use crate::sync::steps::repair::step_repair_stale_tests::lane_of;
use crate::sync::transport::lane_ports::SyncLanePorts;

/// What a server can get wrong about one folder of a batch.
#[derive(Debug, Clone, Copy)]
enum Fault {
    Refuses(u16),
    SaysNothing,
    SaysItTwice,
    BreaksTheBundle,
    ForgesTheSignature,
}

impl Fault {
    /// Whether the folder stays owed, with one try used up.
    const fn costs_a_try(self) -> bool {
        !matches!(self, Self::Refuses(403 | 404))
    }

    /// The answer about the folders of `good`, with this fault in `bad`.
    fn answer(
        self,
        good: &BTreeMap<String, Answer>,
        bad: &str,
        request: &HttpRequest,
    ) -> HttpResponse {
        let mut answers = good.clone();
        match self {
            Self::Refuses(status) => {
                let _ = answers.insert(bad.to_owned(), Err(status));
            }
            Self::SaysNothing => {
                let _ = answers.remove(bad);
            }
            Self::SaysItTwice | Self::BreaksTheBundle | Self::ForgesTheSignature => {}
        }
        let mut body: Value =
            serde_json::from_slice(&folder_answer(&answers, request).body).unwrap();
        let results = body["results"].as_array().unwrap().clone();
        let [of_bad, of_other] = [true, false].map(|is_bad| {
            let item = results
                .iter()
                .find(|item| (item["containerId"] == bad) == is_bad);
            let path = item.map(|item| item["projection"]["path"].clone());
            let head = path.as_ref().and_then(|path| path.as_array()?.last());
            head.and_then(Value::as_str).unwrap_or_default().to_owned()
        });
        match self {
            Self::Refuses(_) | Self::SaysNothing => {}
            Self::SaysItTwice => {
                let again = results.iter().find(|item| item["containerId"] == bad);
                let again = again.unwrap().clone();
                body["results"].as_array_mut().unwrap().push(again);
            }
            Self::BreaksTheBundle => body["bundles"][&of_bad] = json!({}),
            Self::ForgesTheSignature => {
                let other = body["bundles"][&of_other]["event"]["event"]["signature"].clone();
                let signature = &mut body["bundles"][&of_bad]["event"]["event"]["signature"];
                assert!(signature.is_string() && other.is_string() && *signature != other);
                *signature = other;
            }
        }
        json_resp(200, &body)
    }
}

/// Reads `count` folders in one run in which each of `faults` is in the first and
/// then in the middle one. All the others have to come back in that run.
fn only_the_bad_folder_stays_hidden(count: usize, faults: &[Fault]) {
    let mut shared = Shared::new();
    let ids: Vec<String> = (0..count).map(|n| format!("ctr-{n:02}")).collect();
    let ids: Vec<&str> = ids.iter().map(String::as_str).collect();
    let good: BTreeMap<String, Answer> = ids
        .iter()
        .map(|id| {
            let folder = shared.share(&shared.private(id), "write");
            ((*id).to_owned(), Ok(folder))
        })
        .collect();
    for bad in [ids[0], ids[count / 2]] {
        for &fault in faults {
            let case = format!("{bad} of {count}: {fault:?}");
            shared.remove_and_list(&ids);
            let device = &mut shared.device;
            let known = device.held.bundles.clone();
            let run = device.run(|request| fault.answer(&good, bad, request));
            let case = format!("{case}, {:?}", run.outcome.retry);
            // One query, which asks for nothing to be left out of the answer.
            assert_eq!(run.requests.len(), 1, "{case}");
            assert_eq!(
                run.requests[0].body,
                Some(json!({ "containerIds": ids })),
                "{case}"
            );
            let hidden: Vec<&str> = ids.iter().copied().filter(|id| !device.shows(id)).collect();
            assert_eq!(hidden, [bad], "{case}");
            assert!(run.shown(), "{case}");
            assert_eq!(run.outcome.retry.is_some(), fault.costs_a_try(), "{case}");
            let waiting: Vec<(String, i64)> = fault
                .costs_a_try()
                .then(|| (bad.to_owned(), 1))
                .into_iter()
                .collect();
            assert_eq!(device.tries(), waiting, "{case}");
            // What it had verified before is still there.
            let held = &device.held.bundles;
            assert!(known.keys().all(|hash| held.contains_key(hash)), "{case}");

            // It comes back once the server gets it right.
            let row = device.row(bad, PARENT);
            let _ = device.list(&[row]);
            let run = device.run(|request| folder_answer(&good, request));
            assert_eq!(run.folders_asked(), [[bad]], "{case}");
            assert!(device.shows(bad), "{case}");
        }
    }
}

#[test]
fn one_bad_folder_keeps_none_of_the_other_31_from_coming_back() {
    only_the_bad_folder_stays_hidden(32, &[Fault::Refuses(409), Fault::ForgesTheSignature]);
}

/// A verdict in the answer to many counts like the answer to a single read.
#[test]
fn each_folder_gets_the_verdict_that_is_about_it() {
    only_the_bad_folder_stays_hidden(
        3,
        &[
            Fault::Refuses(403),
            Fault::Refuses(404),
            Fault::Refuses(409),
            Fault::Refuses(500),
            Fault::Refuses(503),
            Fault::SaysNothing,
            Fault::SaysItTwice,
            Fault::BreaksTheBundle,
            Fault::ForgesTheSignature,
        ],
    );
}

/// The most that a server can make a device ask with folders it never serves.
#[test]
fn folders_in_conflict_cost_at_most_80_requests_a_start_if_there_are_500() {
    let mut shared = Shared::new();
    let ids: Vec<String> = (0..500).map(|n| format!("ctr-{n:03}")).collect();
    let ids: Vec<&str> = ids.iter().map(String::as_str).collect();
    shared.remove_and_list(&ids);
    let found: BTreeMap<String, Answer> =
        ids.iter().map(|id| ((*id).to_owned(), Err(409))).collect();
    let device = &mut shared.device;
    let starts = [(); 2].map(|()| {
        // What a new session does first.
        assert!(renew_container_restoration_tries(&mut device.db).unwrap());
        let mut requests = 0;
        loop {
            let run = device.run(|request| folder_answer(&found, request));
            if run.requests.is_empty() {
                return requests;
            }
            requests += run.requests.len();
            assert!(requests <= 1_000, "the tries never end");
        }
    });
    println!("500 folders in conflict, requests of two starts: {starts:?}");
    // Five tries each, and 32 folders in a request.
    assert!(starts[0] > 0 && starts[0] <= 80, "{starts:?}");
    assert!(starts[0] + starts[1] <= 160, "{starts:?}");
}

#[test]
fn folders_that_are_never_served_do_not_hold_up_the_one_behind_them() {
    let mut shared = Shared::new();
    let ids: Vec<String> = (0..33).map(|n| format!("ctr-{n:02}")).collect();
    let ids: Vec<&str> = ids.iter().map(String::as_str).collect();
    let last = ids[32];
    let mut found: BTreeMap<String, Answer> =
        ids.iter().map(|id| ((*id).to_owned(), Err(409))).collect();
    let folder = shared.share(&shared.private(last), "write");
    let _ = found.insert(last.to_owned(), Ok(folder));
    shared.remove_and_list(&ids);
    let device = &mut shared.device;
    let run = device.run(|request| folder_answer(&found, request));
    assert!(run.outcome.more_owed && !device.shows(last));
    let run = device.run(|request| folder_answer(&found, request));
    assert!(run.shown() && device.shows(last));
}

/// All three folders are signed by somebody this device has not met. None must
/// look as if nobody had signed it because another one already asked.
#[test]
fn a_signer_who_cannot_be_read_now_is_asked_for_once_and_costs_no_folder_a_try() {
    let ids = ["ctr-a", "ctr-b", "ctr-c"];
    let mut shared = Shared::new();
    let found = ids.map(|id| {
        (
            id.to_owned(),
            Ok(shared.share(&shared.private(id), "write")),
        )
    });
    let found = BTreeMap::from(found);
    shared.remove_and_list(&ids);
    shared.device.lane = lane_of(&shared.world.bob);
    let run = shared.device.run(|request| {
        if request.url.ends_with(FOLDER_QUERY) {
            folder_answer(&found, request)
        } else {
            json_resp(503, &json!({ "error": "later" }))
        }
    });
    assert!(run.outcome.retry.is_some() && !run.turned_down());
    let waiting = ids.map(|id| (id.to_owned(), 0));
    assert_eq!(shared.device.tries(), waiting, "{:?}", run.outcome.retry);
    assert_eq!(run.folders_asked().len(), 1);
    assert_eq!(run.requests.len(), 2);
    let signer = &run.requests[1].url;
    assert!(signer.ends_with("/auth/user-identity/alice"), "{signer}");
}

fn batch_leaf_hash(results: &[Value], id: &str) -> String {
    results.iter().find(|it| it["containerId"] == id).unwrap()["projection"]["path"]
        .as_array()
        .unwrap()
        .last()
        .unwrap()
        .as_str()
        .unwrap()
        .to_owned()
}

/// The batch query sends no `knownCitations`, so a dishonest server cannot use
/// `omittedBundles` to poison sibling folders or cite held bundles / KEK levels
/// alongside a forged signature to evict held citations or hide an incident.
#[test]
fn uncited_batch_answers_reject_omitted_citations_and_preserve_held_cache() {
    let mut shared = Shared::new();
    let ids = ["ctr-a", "ctr-b"];
    let good: BTreeMap<String, Answer> = ids
        .iter()
        .map(|id| {
            (
                (*id).to_owned(),
                Ok(shared.share(&shared.private(id), "write")),
            )
        })
        .collect();
    shared.remove_and_list(&ids);
    let prime = shared.device.run(|req| folder_answer(&good, req));
    assert!(prime.shown() && shared.device.shows("ctr-a") && shared.device.shows("ctr-b"));
    let held_bundles_before = shared.device.held.bundles.clone();
    let held_keks_before = shared.device.held.kek_levels.clone();
    assert!(!held_bundles_before.is_empty() && !held_keks_before.is_empty());

    // Case 1: unheld hash in `omittedBundles` + held KEK `levelDigest` on `ctr-b` with forged sig.
    shared.remove_and_list(&ids);
    let held_digest = held_keks_before.keys().next().unwrap().clone();
    let run = shared.device.run(|req| {
        let mut body: Value = serde_json::from_slice(&folder_answer(&good, req).body).unwrap();
        let results = body["results"].as_array().unwrap().clone();
        let (leaf_a, leaf_b) = (
            batch_leaf_hash(&results, "ctr-a"),
            batch_leaf_hash(&results, "ctr-b"),
        );
        body["bundles"][&leaf_b]["event"]["event"]["signature"] =
            body["bundles"][&leaf_a]["event"]["event"]["signature"].clone();
        body["omittedBundles"] = json!(["0".repeat(64)]);
        for item in body["results"].as_array_mut().unwrap() {
            if item["containerId"] == "ctr-b" {
                let keks = item["projection"]["containerKeks"].as_array_mut().unwrap();
                let history = keks[0]["containerManifestHistory"].clone();
                keks[0] = json!({
                    "levelDigest": held_digest,
                    "containerManifestHistory": history,
                });
            }
        }
        json_resp(200, &body)
    });
    assert!(shared.device.shows("ctr-a"));
    assert!(!shared.device.shows("ctr-b"));
    assert!(run.outcome.retry.is_some());
    assert_eq!(shared.device.held.bundles.len(), held_bundles_before.len());
    assert_eq!(shared.device.held.kek_levels.len(), held_keks_before.len());

    // Case 2: held bundle in `omittedBundles` + forged sig on `ctr-b` must still record incident.
    let leaf_a_bundle = good["ctr-a"].as_ref().unwrap()["path"]
        .as_array()
        .unwrap()
        .last()
        .unwrap();
    let held_a_hash = leaf_a_bundle["manifestHash"].as_str().unwrap().to_owned();
    let sig_from_a = leaf_a_bundle["event"]["event"]["signature"].clone();
    assert!(shared.device.held.bundles.contains_key(&held_a_hash));
    assert_eq!(
        list_security_incidents(&mut shared.device.db, 10)
            .unwrap()
            .len(),
        0
    );
    shared.remove_and_list(&["ctr-b"]);
    let _ = shared.device.run(|req| {
        let mut body: Value = serde_json::from_slice(&folder_answer(&good, req).body).unwrap();
        let leaf_b = batch_leaf_hash(body["results"].as_array().unwrap(), "ctr-b");
        body["bundles"][&leaf_b]["event"]["event"]["signature"] = sig_from_a.clone();
        body["omittedBundles"] = json!([held_a_hash]);
        json_resp(200, &body)
    });
    assert!(!shared.device.shows("ctr-b"));
    assert!(shared.device.held.bundles.contains_key(&held_a_hash));
    let incidents = list_security_incidents(&mut shared.device.db, 10).unwrap();
    assert_eq!(incidents.len(), 1, "incident hidden: {incidents:?}");
}

/// Local SQLite failures during verification must propagate as `Err` instead of
/// charging a try and returning `TurnedDown`.
#[test]
fn local_database_failure_propagates_instead_of_turning_down() {
    let mut shared = Shared::new();
    let folder = shared.share(&shared.private("ctr-a"), "write");
    let found = BTreeMap::from([("ctr-a".to_owned(), Ok(folder))]);
    shared.remove_and_list(&["ctr-a"]);
    let _ = shared
        .device
        .db
        .exec(&SqlQuery {
            sql: r#"CREATE TRIGGER fail_cp BEFORE INSERT ON "access_manifest_checkpoints"
                    BEGIN SELECT RAISE(ABORT, 'disk full'); END"#
                .to_owned(),
            bindings: Vec::new(),
        })
        .unwrap();
    let mut http = DynamicMockHttp::new(|req| folder_answer(&found, req));
    let mut step = ContainerRestorationStep::new(StringSet::new(), "shown".to_owned());
    let err = run_step_machine_blocking(
        &mut shared.device.lane,
        &mut SyncLanePorts::new(
            &mut shared.device.db,
            &mut authed_mock_client(&mut http, &FixedClock(2_000)),
            &PureRustBulkCrypto,
            &mut SplitMixRng(0xB0B),
            &mut shared.device.held,
        ),
        NOW,
        |deps, incoming| step.step(deps, incoming),
    )
    .unwrap_err();
    assert!(
        matches!(err, SyncError::Repo(RepoError::Storage(_))),
        "expected storage error, got {err:?}"
    );
    assert_eq!(shared.device.tries(), [("ctr-a".to_owned(), 0)]);
}
