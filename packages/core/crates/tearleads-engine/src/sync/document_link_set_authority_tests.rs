//! Bob moves a document. Alice's team may write to the folder he moves it to.
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use serde_json::{Value, json};
use tearleads_client::ports::HttpRequest;
use tearleads_core::canonical::StringMap;

use super::SyncError;
use super::document_link_set::{DocumentLinkSetOp, mutate_document_link_set};
use super::document_link_set_authority::assert_link_set_author_access;
use super::document_link_set_bundle::parse_doc_link_state;
use super::executor_trust::fetch_and_verify_container_projection;
use super::mutations::ContainerShareRecipient;
use super::projections_wire::HeldProjectionCitations;
use super::served_organization_tests::{DOCUMENT, FOLDER, document_in};
use super::step_recipient_refresh_fixtures::{CLOCK, policy_answer, team_of};
use super::step_repair_stale_tests::lane_of;
use crate::admin::group_commit::GroupCommitChange;
use crate::admin_group_commit_fixtures::{ADMINS, ORG, Organization, SIGNED_AT, TEAM};
use crate::blobs::PureRustBulkCrypto;
use crate::sync_container_query_helpers::{
    encode_container_query_response, encode_document_query_response, share_container_to,
};
use crate::sync_container_test_helpers::{
    DynamicMockHttp, SplitMixRng, authed_mock_client, make_root_plan, signer_keys_for, status_resp,
};
use crate::sync_transport_tests::json_resp;
use crate::test_support::{TestRng, seed_container};

const TARGET: &str = "ctr-target";

fn groups_served(org: &mut Organization) -> StringMap<Value> {
    StringMap::from([ADMINS, TEAM].map(|id| (id.to_owned(), org.served_group(id))))
}

/// Links Bob's document into the folder of the team. His device has read the team
/// without him in it, and the server adds him before the link if he `joins`. Its copy
/// of the folder is from before the team was let in, unless it `knows_grant`.
/// Returns how often the team was read for the link and how many links were sent.
fn link_of_bob(joins: bool, knows_grant: bool) -> (usize, usize, Result<bool, SyncError>) {
    let mut org = Organization::new();
    let create = GroupCommitChange::Create {
        payload_ciphertext: "sealed-name".to_owned(),
    };
    let commit = org.author("create", TEAM, &create).unwrap();
    org.apply(&commit);
    let team = team_of(&mut org);
    let before = groups_served(&mut org);
    let mut elsewhere = Organization::new();
    elsewhere.apply(&commit);
    if joins {
        let addition = elsewhere.bob.addition();
        let commit = elsewhere.author("add-bob", TEAM, &addition).unwrap();
        elsewhere.apply(&commit);
    }
    let now = groups_served(&mut elsewhere);

    let (alice, bob) = (org.alice.actor(), org.bob.actor());
    let home = make_root_plan(&mut TestRng(61), ORG, FOLDER, &bob);
    let document = document_in(&bob, &home.writer_projection);
    let target = make_root_plan(&mut TestRng(62), ORG, TARGET, &alice);
    let before_grant = target.writer_projection.clone();
    let team = ContainerShareRecipient::Group {
        policy: &team,
        access_level: "write",
    };
    let rng = &mut SplitMixRng(63);
    let (target, _) = share_container_to(rng, &target.writer_projection, &alice, &team, SIGNED_AT);
    let db = &mut org.storage;
    for id in [FOLDER, TARGET] {
        seed_container(db, id, ORG, None, true);
    }
    let mut exec = lane_of(&bob);
    for (identity, key) in signer_keys_for(&[&alice, &bob]) {
        exec.register_trusted_signer_key(identity, key).unwrap();
    }

    let answer = |groups: &StringMap<Value>, req: &HttpRequest| {
        if let Some(found) = policy_answer(groups, req) {
            found
        } else if req.url.contains("/auth/device-states/") {
            status_resp(404, &json!({ "error": "no devices" }))
        } else if req.url.ends_with("/documents/writer-projections/query") {
            encode_document_query_response(&document)
        } else if req.url.ends_with("/containers/writer-projections/query") {
            encode_container_query_response(&[&target])
        } else {
            json_resp(200, &json!([]))
        }
    };
    let held = &mut HeldProjectionCitations::default();
    let mut http = DynamicMockHttp::new(|req: &HttpRequest| answer(&before, req));
    let client = &mut authed_mock_client(&mut http, &CLOCK);
    let read =
        fetch_and_verify_container_projection(&mut exec, db, client, held, TARGET, SIGNED_AT);
    let _ = read.unwrap();
    if !knows_grant {
        exec.prime_verified_container_projection(TARGET.to_owned(), before_grant);
    }

    let mut http = DynamicMockHttp::new(|req: &HttpRequest| answer(&now, req));
    let client = &mut authed_mock_client(&mut http, &CLOCK);
    let result = mutate_document_link_set(
        &mut exec,
        db,
        client,
        &PureRustBulkCrypto,
        rng,
        held,
        DOCUMENT,
        TARGET,
        DocumentLinkSetOp::Link,
        SIGNED_AT,
    );
    let count = |part: &str| {
        http.requests
            .iter()
            .filter(|req| req.url.contains(part))
            .count()
    };
    let team_reads = count(&format!("/principals/group/{TEAM}/"));
    (team_reads, count("/link"), result.map(|done| done.mutated))
}

#[test]
fn a_link_goes_through_once_the_author_is_in_a_group_that_may_write() {
    for knows_grant in [true, false] {
        let (reads, sent, result) = link_of_bob(true, knows_grant);
        assert_eq!((reads, sent), (1, 1), "{knows_grant}: {result:?}");
        assert!(result.unwrap());
    }
}

/// The group is read again once, and not for as long as the server says the same.
#[test]
fn a_link_of_someone_who_is_in_no_group_that_may_write_is_refused() {
    for knows_grant in [true, false] {
        let (reads, sent, result) = link_of_bob(false, knows_grant);
        assert_eq!((reads, sent), (1, 0), "{knows_grant}: {result:?}");
        assert!(matches!(result, Err(SyncError::ContainerAuthorAccess(_))));
    }
}

/// Taking a document out of a folder leaves it to whoever may write to the others.
#[test]
fn a_document_stays_in_a_folder_if_the_author_may_not_write_to_the_others() {
    let org = Organization::new();
    let (alice, bob) = (org.alice.actor(), org.bob.actor());
    let alices = make_root_plan(&mut TestRng(64), ORG, FOLDER, &alice).writer_projection;
    let bobs = make_root_plan(&mut TestRng(65), ORG, TARGET, &bob).writer_projection;
    let exec = lane_of(&bob);
    for (op, also_bobs, allowed) in [
        (DocumentLinkSetOp::Unlink, None, false),
        (DocumentLinkSetOp::Unlink, Some("ctr-other"), true),
        (DocumentLinkSetOp::Link, None, true),
    ] {
        let mut document = document_in(&bob, &bobs);
        let mut paths = vec![alices.clone(), bobs.clone()];
        let mut linked = vec![FOLDER, TARGET];
        if let Some(id) = also_bobs {
            paths.push(make_root_plan(&mut TestRng(66), ORG, id, &bob).writer_projection);
            linked.push(id);
        }
        document["authorizingContainerPaths"] = Value::Array(paths);
        document["documentManifest"]["state"]["linkedContainerIds"] = json!(linked);
        let state = parse_doc_link_state(&document).unwrap();
        let access = assert_link_set_author_access(&exec, op, &document, &bobs, &state);
        assert_eq!(access.is_ok(), allowed, "{op:?} {also_bobs:?}: {access:?}");
    }
}
