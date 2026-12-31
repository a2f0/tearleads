//! Regression tests for Round-2 findings: retaining founder org policies across
//! rejected extras, hydrating group policies on carried descendants, and
//! settling shared-ancestor false records past unreferenced authorizing paths.
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use std::cell::Cell;

use serde_json::json;
use tearleads_client::ports::{SqlQuery, StoragePort};
use tearleads_client::repos::checkpoints::{
    AccessManifestCheckpoint, advance_access_manifest_checkpoint, get_access_manifest_checkpoint,
    get_principal_policy_checkpoint,
};
use tearleads_core::canonical::StringMap;
use tearleads_core::keying::KeyingVerificationCode;

use crate::admin::tests::admin_group_commit_fixtures::{BOB, ORG, SIGNED_AT};
use crate::sync::tests::sync_container_query_helpers::{
    encode_container_query_response, encode_document_query_response, share_container_to,
};
use crate::sync::tests::sync_container_stale_projection_helpers::{
    assert_refused, folder_in, rekeyed,
};
use crate::sync::tests::sync_container_test_helpers::{
    SplitMixRng, make_root_plan, signer_keys_for,
};
use crate::test_support::TestRng;

use crate::sync::mutations::projection_signers::Signatures;
use crate::sync::mutations::{ContainerShareRecipient, rebase_container_writer_projection};
use crate::sync::steps::policy::step_projection::FetchVerifiedProjectionStep;
use crate::sync::steps::repair::step_recipient_refresh_fixtures::policy_answer;
use crate::sync::steps::repair::step_recipient_refresh_identity_tests::{Here, introduce_signer};
use crate::sync::steps::repair::step_recipient_refresh_tests::{asks_below, needs_a_key_below};
use crate::sync::steps::repair::step_repair_stale_tests::lane_of;
use crate::sync::trust::held_people_fixtures::{
    FOLDER, rekeyed_by, rekeyed_in, shared_by, two_danas,
};
use crate::sync::trust::invented_signer_policy_tests::{
    install_policy_without_identities, self_signed_v1_group, share_with_group_as,
};
use crate::sync::trust::invented_signer_policy_v2_tests::{
    assert_no_policy_checkpoint, v1_org_bundle,
};
use crate::sync::trust::invented_signer_tests::two_bobs;
use crate::sync::trust::served_organization::{
    ServedProjectionRef, hold_to_known_organization_for, settle_false_records,
};
use crate::sync::trust::served_organization_tests::{DOCUMENT, document_in};

const MISMATCH: KeyingVerificationCode = KeyingVerificationCode::HashMismatch;

/// Round-2 Finding 1 (Major): Rejecting a batch extra in `accept_served` must
/// not drop the staged organization policy checkpoint relied on by an accepted
/// new root folder.
#[test]
fn rejected_extra_keeps_org_policy_relied_on_by_accepted_new_root() {
    const BAD_EXTRA: &str = "ctr-bad-extra";
    let here = Here::new();
    let [bob, _] = two_bobs();
    let [dana, invented] = two_danas(ORG);
    let org_policies = StringMap::from([(ORG.to_owned(), v1_org_bundle(ORG, &here.alice))]);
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
        install_policy_without_identities(&mut here, &group.policy);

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
    let root = make_root_plan(&mut TestRng(40), ORG, FOLDER, &here.alice).writer_projection;
    let unreferenced_child = folder_in(&mut TestRng(41), &root, "ctr-unref-child", &here.alice);
    let referenced_child = folder_in(&mut TestRng(42), &root, "ctr-ref-child", &here.alice);
    let mut document = document_in(&here.alice, &referenced_child);
    let signers = signer_keys_for(&[&here.alice]);
    let signatures = Signatures::of_document(
        crate::sync::mutations::projection_verify::DocumentProjectionWire::from_wire(&document),
        &signers,
        &StringMap::new(),
    )
    .unwrap();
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
    let false_records = hold_to_known_organization_for(
        &mut here.org.storage,
        ServedProjectionRef::from_wire(&document),
        Some(&signatures),
    )
    .unwrap();
    settle_false_records(&mut here.org.storage, false_records, SIGNED_AT).unwrap();
    assert!(
        get_access_manifest_checkpoint(&mut here.org.storage, "container", "org-false", FOLDER)
            .unwrap()
            .is_none(),
        "false checkpoint on shared ancestor must be settled"
    );
}

/// Round-3 & Round-5 Blockers: An unreferenced folder stuffed into a document
/// projection's `documentManifestContainerPaths` citing a self-signed v1 group
/// policy must never commit that group or pin its unpinned signer (whether the
/// smuggled folder is signed by the invented victim or by Alice alone).
#[test]
fn unreferenced_folder_citing_self_signed_group_does_not_commit_group() {
    for (smuggled, unrelated_id, signed_by_victim) in [
        ("grp-smuggled", "ctr-unrelated-grp", true),
        ("grp-smuggled-nonproj", "ctr-unrelated-nonproj", false),
    ] {
        let mut here = Here::new();
        let [dana, invented] = two_danas(ORG);
        let folder = here.folder_shared_with(&dana.actor);
        let (fake_policy, fake_bundle) = self_signed_v1_group(smuggled, &invented);
        let with_group = if signed_by_victim {
            let unrelated = shared_by(&here.alice, unrelated_id, &invented.actor);
            share_with_group_as(&unrelated, &invented, &here.alice, &fake_policy, 45)
        } else {
            let unrelated =
                make_root_plan(&mut TestRng(51), ORG, unrelated_id, &here.alice).writer_projection;
            let recipient = ContainerShareRecipient::Group {
                policy: &fake_policy,
                access_level: "admin",
            };
            share_container_to(
                &mut SplitMixRng(52),
                &unrelated,
                &here.alice,
                &recipient,
                SIGNED_AT,
            )
            .0
        };
        let mut document = document_in(&here.alice, &folder);
        document["documentContainerManifestHistory"] =
            with_group["containerKeks"][0]["containerManifestHistory"].clone();
        document["documentManifestContainerPaths"] = json!([with_group["path"]]);
        let served_groups = StringMap::from([(smuggled.to_owned(), fake_bundle)]);
        let step = FetchVerifiedProjectionStep::document(DOCUMENT);
        here.read_while(step, None, |req| {
            policy_answer(&served_groups, req)
                .or_else(|| invented.introduce(req))
                .unwrap_or_else(|| encode_document_query_response(&document))
        })
        .unwrap();
        here.assert_knows_nothing_of(dana.id(), smuggled);
        assert_no_policy_checkpoint(
            &mut here,
            "group",
            smuggled,
            "unreferenced folder must not commit staged group policy",
        );
        assert!(here.lane.group_policies().get(smuggled).is_none());
        // A subsequent forged folder signed by invented Dana must still be refused.
        let forged = rekeyed_by(&invented.actor, &folder, [&here.alice, &invented.actor]);
        let refused = here.read_while(
            FetchVerifiedProjectionStep::container(FOLDER),
            None,
            |req| {
                invented
                    .introduce(req)
                    .unwrap_or_else(|| encode_container_query_response(&[&forged]))
            },
        );
        assert_refused(smuggled, refused, MISMATCH);
        here.assert_knows_nothing_of(dana.id(), "after forged folder");
    }
}

/// Round-3 Major: `ContainerMutationContext::accept_document` must refuse
/// unlinked `authorizingContainerPaths` without advancing checkpoints and
/// enforce rollback/equivocation on public folders.
#[test]
fn accept_document_skips_unreferenced_authorizing_path_and_checks_public_folders() {
    const UNRELATED: &str = "ctr-unrelated-direct";
    let mut here = Here::new();
    let [dana, _] = two_danas(ORG);
    let folder = here.folder_shared_with(&dana.actor);
    let newest = rekeyed_by(&here.alice, &folder, [&here.alice, &dana.actor]);
    let unrelated = shared_by(&here.alice, UNRELATED, &dana.actor);

    let mut doc_with_extra = document_in(&here.alice, &folder);
    doc_with_extra["authorizingContainerPaths"]
        .as_array_mut()
        .unwrap()
        .push(unrelated);
    let stale_public = here.document_beside(DOCUMENT, &here.alice, &folder, &folder);
    let fork_folder = rekeyed_by(&dana.actor, &folder, [&here.alice, &dana.actor]);
    let fork_public = here.document_beside(DOCUMENT, &here.alice, &folder, &fork_folder);

    for (id, pk) in signer_keys_for(&[&dana.actor]) {
        here.lane.register_trusted_signer_key(id, pk).unwrap();
    }
    let ctx = here.lane.mutation_context(SIGNED_AT);
    let refused = ctx
        .accept_document(
            &mut here.org.storage,
            crate::sync::mutations::DocumentProjectionWire::from_wire(&doc_with_extra),
        )
        .unwrap_err();
    assert!(refused.to_string().contains("not linked to"), "{refused:?}");
    assert!(
        get_access_manifest_checkpoint(&mut here.org.storage, "container", ORG, UNRELATED)
            .unwrap()
            .is_none(),
        "accept_document must not advance unreferenced authorizingContainerPaths"
    );
    ctx.accept(
        &mut here.org.storage,
        crate::sync::mutations::ContainerProjectionWire::from_wire(&newest),
    )
    .unwrap();
    assert_refused(
        "accept_document rollback",
        ctx.accept_document(
            &mut here.org.storage,
            crate::sync::mutations::DocumentProjectionWire::from_wire(&stale_public),
        ),
        KeyingVerificationCode::Rollback,
    );
    assert_refused(
        "accept_document equivocation",
        ctx.accept_document(
            &mut here.org.storage,
            crate::sync::mutations::DocumentProjectionWire::from_wire(&fork_public),
        ),
        KeyingVerificationCode::Equivocation,
    );
}

/// Round-3 Minor: `GroupPrincipalPolicyRef::merged_with` must preserve
/// non-empty `member_identities` when merging equal `state_hash` entries.
#[test]
fn merged_with_preserves_member_identities_on_same_state_hash() {
    let mut here = Here::new();
    let [bob, _] = two_bobs();
    let group = here.group_with(&bob);
    let populated = group.policy;
    assert!(!populated.member_identities.is_empty());
    let mut empty = populated.clone();
    empty.member_identities = tearleads_core::canonical::StringMap::new();
    for hist in &mut empty.historical_heads {
        hist.member_identities = tearleads_core::canonical::StringMap::new();
    }
    let merged = empty.merged_with(populated.clone());
    assert_eq!(merged.member_identities, populated.member_identities);
}
