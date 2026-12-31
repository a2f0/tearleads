//! Bob moves a document. A group of Alice's may write to the folder he moves it to.
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use serde_json::{Value, json};
use tearleads_client::ports::HttpRequest;
use tearleads_core::canonical::StringMap;

use crate::admin::group_commit::GroupCommitChange;
use crate::admin::tests::admin_group_commit_fixtures::{
    ADMINS, ORG, Organization, SIGNED_AT, TEAM,
};
use crate::blobs::PureRustBulkCrypto;
use crate::sync::SyncError;
use crate::sync::documents::document_link_set::{DocumentLinkSetOp, mutate_document_link_set};
use crate::sync::documents::document_link_set_authority::assert_link_set_author_access;
use crate::sync::documents::document_link_set_load::{
    VerifiedLinkSetContainer, VerifiedLinkSetDocument,
};
use crate::sync::documents::document_link_set_parse::parse_doc_link_state;
use crate::sync::mutations::ContainerShareRecipient;
use crate::sync::proj::projections_wire::HeldProjectionCitations;
use crate::sync::runner::executor_trust::fetch_and_verify_container_projection;
use crate::sync::steps::repair::step_recipient_refresh_fixtures::{CLOCK, group_of, policy_answer};
use crate::sync::steps::repair::step_repair_stale_tests::lane_of;
use crate::sync::tests::sync_container_query_helpers::{
    encode_container_query_response, encode_document_query_response, share_container_to,
};
use crate::sync::tests::sync_container_stale_projection_helpers::rekeyed_for;
use crate::sync::tests::sync_container_test_helpers::{
    DynamicMockHttp, SplitMixRng, authed_mock_client, make_root_plan, signer_keys_for, status_resp,
};
use crate::sync::tests::sync_transport_tests::json_resp;
use crate::sync::trust::served_organization_tests::{DOCUMENT, FOLDER, document_in};
use crate::test_support::{TestRng, seed_container};

const TARGET: &str = "ctr-target";
const OTHER: &str = "ctr-other";
/// Admins answers for itself, the team is under Admins.
const CASES: [(&str, bool); 4] = [(TEAM, true), (TEAM, false), (ADMINS, true), (ADMINS, false)];

pub(in crate::sync) fn policies_served(org: &mut Organization) -> StringMap<Value> {
    let policies = [("organization", ORG), ("group", ADMINS), ("group", TEAM)];
    StringMap::from(policies.map(|(kind, id)| (id.to_owned(), org.served(kind, id))))
}

/// Links Bob's document into the folder of `group`. His device has read and stored the
/// group without him in it, and the server adds him before the link if he `joins`.
/// Unless it `knows_grant`, it has a copy of the folder from before the group was let
/// in, and knows the group from another folder.
/// Returns how often the group was read for the link and how many links were sent.
fn link_of_bob(
    group: &str,
    joins: bool,
    knows_grant: bool,
) -> (usize, usize, Result<bool, SyncError>) {
    let mut org = Organization::new();
    let create = GroupCommitChange::Create {
        payload_ciphertext: "sealed-name".to_owned(),
    };
    let commit = org.author("create", TEAM, &create).unwrap();
    org.apply(&commit);
    let policy = group_of(&mut org, group);
    let before = policies_served(&mut org);
    let mut elsewhere = Organization::new();
    elsewhere.apply(&commit);
    if joins {
        let addition = elsewhere.bob.addition();
        let commit = elsewhere.author("add-bob", group, &addition).unwrap();
        elsewhere.apply(&commit);
    }
    let now = policies_served(&mut elsewhere);
    let policy_now = group_of(&mut elsewhere, group);

    let (alice, bob) = (org.alice.actor(), org.bob.actor());
    let home = make_root_plan(&mut TestRng(61), ORG, FOLDER, &bob);
    let document = document_in(&bob, &home.writer_projection);
    let [before_grant, other] = [TARGET, OTHER]
        .map(|id| make_root_plan(&mut TestRng(62), ORG, id, &alice).writer_projection);
    let recipient = ContainerShareRecipient::Group {
        policy: &policy,
        access_level: "write",
    };
    let rng = &mut SplitMixRng(63);
    let [target, other] = [&before_grant, &other]
        .map(|folder| share_container_to(rng, folder, &alice, &recipient, SIGNED_AT).0);
    // Nobody in the team could open its key, so it got a new one with Bob. The server
    // demands a new key for each of the group's folders in the same commit.
    let target_now = if policy_now.key_epoch == policy.key_epoch {
        target.clone()
    } else {
        let groups = StringMap::from([(group.to_owned(), policy_now)]);
        rekeyed_for(&target, &alice, &groups)
    };
    let db = &mut org.storage;
    for id in [FOLDER, TARGET, OTHER] {
        seed_container(db, id, ORG, None, true);
    }
    let mut exec = lane_of(&bob);
    for (identity, key) in signer_keys_for(&[&alice, &bob]) {
        exec.register_trusted_signer_key(identity, key).unwrap();
    }

    let answer = |groups: &StringMap<Value>, folder: &Value, req: &HttpRequest| {
        if let Some(found) = policy_answer(groups, req) {
            found
        } else if req.url.contains("/auth/device-states/") {
            status_resp(404, &json!({ "error": "no devices" }))
        } else if req.url.ends_with("/documents/writer-projections/query") {
            encode_document_query_response(&document)
        } else if req.url.ends_with("/containers/writer-projections/query") {
            encode_container_query_response(&[folder])
        } else {
            json_resp(200, &json!({ "attachments": [] }))
        }
    };
    let held = &mut HeldProjectionCitations::default();
    let read = if knows_grant {
        vec![(TARGET, &target)]
    } else {
        vec![(TARGET, &before_grant), (OTHER, &other)]
    };
    for (id, folder) in read {
        let mut http = DynamicMockHttp::new(|req: &HttpRequest| answer(&before, folder, req));
        let client = &mut authed_mock_client(&mut http, &CLOCK);
        let read =
            fetch_and_verify_container_projection(&mut exec, db, client, held, id, SIGNED_AT);
        let _ = read.unwrap();
    }
    if !knows_grant {
        exec.prime_verified_container_projection(TARGET.to_owned(), before_grant.clone());
    }

    let mut http = DynamicMockHttp::new(|req: &HttpRequest| answer(&now, &target_now, req));
    let client = &mut authed_mock_client(&mut http, &CLOCK);
    let mut ports =
        crate::sync::MutationPorts::new(&mut exec, db, client, &PureRustBulkCrypto, rng, held);
    let result = mutate_document_link_set(
        &mut ports,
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
    let reads = count(&format!("/principals/group/{group}/"));
    (reads, count("/link"), result.map(|done| done.mutated))
}

#[test]
fn a_link_goes_through_once_the_author_is_in_a_group_that_may_write() {
    for (group, knows_grant) in CASES {
        let (reads, sent, result) = link_of_bob(group, true, knows_grant);
        assert_eq!((reads, sent), (1, 1), "{group} {knows_grant}: {result:?}");
        assert!(result.unwrap());
    }
}

/// The group is read again once, and not for as long as the server says the same.
#[test]
fn a_link_of_someone_who_is_in_no_group_that_may_write_is_refused() {
    for (group, knows_grant) in CASES {
        let (reads, sent, result) = link_of_bob(group, false, knows_grant);
        assert_eq!((reads, sent), (1, 0), "{group} {knows_grant}: {result:?}");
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
        (DocumentLinkSetOp::Unlink, Some(OTHER), true),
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
        let verified_doc = VerifiedLinkSetDocument::from_verified_for_test(document);
        let verified_bobs = VerifiedLinkSetContainer::from_verified_for_test(bobs.clone());
        let state = parse_doc_link_state(verified_doc.as_raw()).unwrap();
        let access =
            assert_link_set_author_access(&exec, op, &verified_doc, &verified_bobs, &state);
        assert_eq!(access.is_ok(), allowed, "{op:?} {also_bobs:?}: {access:?}");
    }
}
