//! Regression tests for Round-2 findings: retaining founder org policies across
//! rejected extras, hydrating group policies on carried descendants, and
//! settling shared-ancestor false records past unreferenced authorizing paths.
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use std::cell::Cell;

use serde_json::json;
use tearleads_client::ports::{SqlQuery, StoragePort};
use tearleads_client::repos::checkpoints::{
    AccessManifestCheckpoint, advance_access_manifest_checkpoint,
    advance_principal_policy_checkpoint, get_access_manifest_checkpoint,
    get_principal_policy_checkpoint, pin_principal_policy_owner,
};
use tearleads_core::canonical::StringMap;
use tearleads_core::keying::KeyingVerificationCode;

use crate::admin_group_commit_fixtures::{BOB, ORG, SIGNED_AT, TEAM};
use crate::sync_container_query_helpers::{encode_container_query_response, share_container_to};
use crate::sync_container_stale_projection_helpers::{assert_refused, folder_in, rekeyed};
use crate::sync_container_test_helpers::{SplitMixRng, make_root_plan};
use crate::test_support::TestRng;

use super::held_people_fixtures::{FOLDER, rekeyed_by, rekeyed_in, shared_by, two_danas};
use super::invented_signer_tests::two_bobs;
use super::mutations::{ContainerShareRecipient, rebase_container_writer_projection};
use super::served_organization_tests::document_in;
use super::step_projection::FetchVerifiedProjectionStep;
use super::step_recipient_refresh_fixtures::policy_answer;
use super::step_recipient_refresh_identity_tests::{Here, introduce_signer};
use super::step_recipient_refresh_tests::{asks_below, needs_a_key_below};
use super::step_repair_stale_tests::lane_of;

const MISMATCH: KeyingVerificationCode = KeyingVerificationCode::HashMismatch;

/// Round-2 Finding 1 (Major): Rejecting a batch extra in `accept_served` must
/// not drop the staged organization policy checkpoint relied on by an accepted
/// new root folder.
#[test]
fn rejected_extra_keeps_org_policy_relied_on_by_accepted_new_root() {
    const BAD_EXTRA: &str = "ctr-bad-extra";
    let mut here = Here::new();
    let [bob, _] = two_bobs();
    let [dana, invented] = two_danas(ORG);
    let org_policies = StringMap::from([(ORG.to_owned(), here.org.served("organization", ORG))]);
    let root = make_root_plan(&mut TestRng(90), ORG, FOLDER, &here.alice).writer_projection;
    let bad_shared = shared_by(&here.alice, BAD_EXTRA, &dana.actor);
    let bad_extra = rekeyed_by(&invented.actor, &bad_shared, [&here.alice, &invented.actor]);
    // Use a fresh device of Bob's with no stored policy or checkpoint for ORG.
    let mut bob_here = Here::new();
    let _ = bob_here
        .org
        .storage
        .exec(&SqlQuery {
            sql: "DELETE FROM principal_policy_bundles".to_owned(),
            bindings: Vec::new(),
        })
        .unwrap();
    bob_here.lane = lane_of(&bob);
    let alice = here.org.alice.actor();
    assert!(
        get_principal_policy_checkpoint(&mut bob_here.org.storage, "organization", ORG)
            .unwrap()
            .is_none()
    );
    let asked_org = Cell::new(0);
    let step = FetchVerifiedProjectionStep::container_batch(FOLDER, vec![BAD_EXTRA.to_owned()]);
    bob_here
        .read_while(step, None, |req| {
            if req
                .url
                .contains(&format!("/principals/organization/{ORG}/"))
            {
                asked_org.set(asked_org.get() + 1);
            }
            policy_answer(&org_policies, req)
                .or_else(|| introduce_signer(&alice, req))
                .or_else(|| invented.introduce(req))
                .unwrap_or_else(|| encode_container_query_response(&[&root, &bad_extra]))
        })
        .unwrap();
    assert_eq!(asked_org.get(), 1);
    assert!(
        get_principal_policy_checkpoint(&mut bob_here.org.storage, "organization", ORG)
            .unwrap()
            .is_some(),
        "organization policy checkpoint relied on by accepted root must be committed"
    );
    bob_here.assert_knows_nothing_of(dana.id(), "rejected extra");
}

/// Round-2 Finding 2 (Major): Carried descendant repair must hydrate
/// pre-installed group policies missing `member_identities` so honest unpinned
/// group signers on descendants are accepted.
#[test]
fn carried_descendant_hydrates_preinstalled_group_without_member_identities() {
    let [bob, invented] = two_bobs();
    for (label, person, should_accept) in [("invented", &invented, false), ("honest", &bob, true)] {
        let mut here = Here::new();
        let group = here.group_with(&bob);
        let root = make_root_plan(&mut TestRng(5), ORG, "ctr-root", &here.alice).writer_projection;
        let above_start = folder_in(&mut SplitMixRng(30), &root, "ctr-above", &here.alice);
        let below_root = folder_in(&mut SplitMixRng(31), &above_start, "ctr-below", &here.alice);
        let below_shared = share_container_to(
            &mut SplitMixRng(32),
            &below_root,
            &here.alice,
            &ContainerShareRecipient::Group {
                policy: &group.policy,
                access_level: "write",
            },
            SIGNED_AT,
        )
        .0;
        let below_changed = rekeyed_in(&group.policies(), person, &below_shared, &[&here.alice]);
        let above =
            rebase_container_writer_projection(&above_start, &rekeyed(&root, &here.alice)).unwrap();
        let below = rebase_container_writer_projection(&below_changed, &above).unwrap();

        let _ = pin_principal_policy_owner(&mut here.org.storage, "group", TEAM, ORG).unwrap();
        let _ = advance_principal_policy_checkpoint(
            &mut here.org.storage,
            "group",
            TEAM,
            ORG,
            i64::try_from(group.policy.version).unwrap(),
            &group.policy.state_hash,
            SIGNED_AT,
        )
        .unwrap();
        let mut from_page = group.policy.clone();
        from_page.member_identities.clear();
        here.lane.register_group_policy(from_page);

        let done = here.repair(
            &above,
            |req| {
                if asks_below(req) {
                    return Some(encode_container_query_response(&[&below]));
                }
                group.answer(person, req)
            },
            needs_a_key_below,
        );
        if should_accept {
            assert_eq!(done.writes.len(), 2, "{label}: {:?}", done.result);
            assert!(here.stored_key(BOB).is_some(), "{label}");
        } else {
            assert_eq!(done.writes.len(), 1, "{label}: {:?}", done.result);
            assert_refused(label, done.result, MISMATCH);
            here.assert_knows_nothing_of(BOB, label);
        }
    }
}

/// Round-2 Finding 3 (Minor): An unreferenced `authorizingContainerPaths`
/// entry placed before a referenced one that shares an ancestor must not block
/// settling a false record on that shared ancestor.
#[test]
fn unreferenced_sibling_before_referenced_child_still_settles_shared_ancestor() {
    let mut here = Here::new();
    let [dana, _] = two_danas(ORG);
    let root = make_root_plan(&mut TestRng(40), ORG, FOLDER, &here.alice).writer_projection;
    let unreferenced_child = folder_in(&mut TestRng(41), &root, "ctr-unref-child", &here.alice);
    let referenced_child = folder_in(&mut TestRng(42), &root, "ctr-ref-child", &here.alice);
    let mut document = document_in(&here.alice, &referenced_child);
    document["authorizingContainerPaths"] = json!([unreferenced_child, referenced_child]);

    // Plant ORG as the earlier (true) checkpoint and org-false as a later
    // (false) checkpoint on the shared ancestor `FOLDER`.
    let root_hash = root["path"][0]["manifestHash"].as_str().unwrap().to_owned();
    let _ = advance_access_manifest_checkpoint(
        &mut here.org.storage,
        &AccessManifestCheckpoint {
            object_kind: "container".to_owned(),
            organization_id: ORG.to_owned(),
            object_id: FOLDER.to_owned(),
            epoch: 1,
            manifest_hash: root_hash,
            updated_at: "2025-01-01T00:00:00.000Z".to_owned(),
        },
    )
    .unwrap();
    let _ = advance_access_manifest_checkpoint(
        &mut here.org.storage,
        &AccessManifestCheckpoint {
            object_kind: "container".to_owned(),
            organization_id: "org-false".to_owned(),
            object_id: FOLDER.to_owned(),
            epoch: 1,
            manifest_hash: "f".repeat(64),
            updated_at: "2026-01-01T00:00:00.000Z".to_owned(),
        },
    )
    .unwrap();
    here.read_document(&document, &dana).unwrap();
    assert!(
        get_access_manifest_checkpoint(&mut here.org.storage, "container", "org-false", FOLDER)
            .unwrap()
            .is_none(),
        "false checkpoint on shared ancestor must be settled"
    );
}
