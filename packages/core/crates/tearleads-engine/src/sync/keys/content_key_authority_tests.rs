//! What a served content-key bundle has to prove, one claim at a time, and the
//! honest bundles that prove it although their folders changed since.
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use serde_json::{Value, json};
use tearleads_core::canonical::{StringMap, device_signer_name};

use crate::sync::tests::sync_container_query_helpers::share_container_to;
use crate::sync::tests::sync_container_stale_projection_helpers::{folder_in, rekeyed};
use crate::sync::tests::sync_container_test_helpers::{
    SplitMixRng, UserActor, make_group_policy, make_root_plan, signer_keys_for,
};
use crate::test_support::TestRng;

use crate::sync::held_placements::VerifiedDocumentHeadRef;
use crate::sync::keys::content_key_signer_fixture::{
    BundleSpec, DOC, ORG, SIGNED_AT, carried_key_bundle, content_key_bundle_citing,
    document_projection, link_document, unlink_document,
};
use crate::sync::keys::content_key_signer_folder::{FIRST_KEY, Folder, twin};
use crate::sync::mutations::author::{GroupPrincipalPolicyRef, HistoricalGroupPrincipalHead};
use crate::sync::mutations::projection_signers::Signatures;
use crate::sync::mutations::projection_verify::{
    DocumentProjectionWire, verify_document_writer_projection,
};
use crate::sync::mutations::projection_verify_doc::verify_content_key_bundle;
use crate::sync::mutations::projection_verify_doc_key::KeyBundleEvidence;
use crate::sync::mutations::{ContainerShareRecipient, rebase_container_writer_projection};
use crate::sync::runner::executor::DefaultSyncLaneExecutor;
use crate::sync::runner::executor_chain_tests::build_chain_fixture;
use crate::sync::steps::doc::step_doc_parse::ContentKeyBundleWire;
use crate::sync::steps::policy::step_projection_checkpoints::keying_incident_code;
use crate::sync::{SyncError, WriterKeyMap};

const KEY: [u8; 32] = [0x22; 32];

fn judge(projection: &Value, signers: &[&UserActor]) -> Result<(), SyncError> {
    judge_with(projection, &signer_keys_for(signers), &StringMap::new())
}

/// What a device says of the key as the current one. It has to say the same of
/// it as an older one, which a pull serves beside the projection.
fn judge_with(
    projection: &Value,
    keys: &WriterKeyMap,
    policies: &StringMap<GroupPrincipalPolicyRef>,
) -> Result<(), SyncError> {
    let current = verify_document_writer_projection(
        DocumentProjectionWire::from_wire(projection),
        keys,
        policies,
    );
    let evidence = KeyBundleEvidence::of_verified_projection(
        VerifiedDocumentHeadRef::from_verified(projection),
        ORG,
    )
    .unwrap();
    let bundle = &projection["contentKeyBundle"];
    let older = verify_content_key_bundle(
        ContentKeyBundleWire::from_wire(bundle),
        DOC,
        &evidence,
        keys,
        policies,
    );
    let code = |verdict: &Result<(), SyncError>| verdict.as_ref().err().map(keying_incident_code);
    assert_eq!(code(&current), code(&older), "{current:?} {older:?}");
    current
}

/// Serves the key that `signer` made and returns what a device of Alice says.
fn judge_key(
    folder: &mut Folder,
    signer: &UserActor,
    opening: &[&Value],
    targets: &[&Value],
    current: &[&Value],
) -> Result<(), SyncError> {
    let spec = BundleSpec {
        signer,
        epoch: 1,
        key: &KEY,
        opening,
        targets,
    };
    let projection = folder.serve(&spec, current);
    judge(&projection, &[&folder.alice, &folder.bob])
}

/// [`judge_key`] for a signer who claims access through `authorizing` instead.
fn judge_access(
    folder: &mut Folder,
    signer: &UserActor,
    states: &[&Value],
    authorizing: &[&Value],
    current: &[&Value],
) -> Result<(), SyncError> {
    let spec = BundleSpec {
        signer,
        epoch: 1,
        key: &KEY,
        opening: states,
        targets: states,
    };
    let bundle = content_key_bundle_citing(&mut folder.rng, &folder.document, &spec, authorizing);
    let cited = [states, authorizing].concat();
    let projection = document_projection(&folder.document, current, &cited, &bundle);
    judge(&projection, &[&folder.alice, &folder.bob])
}

fn assert_refusal(result: Result<(), SyncError>, code: &str, says: &str) {
    let err = result.expect_err("the bundle was accepted");
    assert_eq!(keying_incident_code(&err), Some(code), "{err}");
    assert!(err.to_string().contains(says), "{err}");
}

/// Everybody who signed counts, so that the device compares who they are: whoever made the
/// document, whoever put it into another folder, and whoever made the key.
#[test]
fn everybody_who_signed_a_document_is_a_signer() {
    for (made_by, key_by) in [("bob", "alice"), ("alice", "bob"), ("alice", "alice")] {
        let mut folder = Folder::new();
        let shared = folder.shared_with_bob("write");
        let [made, key] = [made_by, key_by].map(|id| match id {
            "bob" => twin(&folder.bob),
            _ => twin(&folder.alice),
        });
        folder.document = link_document(&mut folder.rng, &shared, &made, &FIRST_KEY, None);
        let spec = BundleSpec {
            signer: &key,
            epoch: 1,
            key: &FIRST_KEY,
            opening: &[&shared],
            targets: &[&shared],
        };
        let projection = folder.serve(&spec, &[&shared]);
        let keys = signer_keys_for(&[&folder.alice, &folder.bob]);
        let signed = Signatures::of_document(
            DocumentProjectionWire::from_wire(&projection),
            &keys,
            &StringMap::new(),
        )
        .unwrap();
        let has_bob = made_by == "bob" || key_by == "bob";
        assert!(signed.signers().contains("alice"), "{made_by} {key_by}");
        assert_eq!(
            signed.signers().contains("bob"),
            has_bob,
            "{made_by} {key_by}"
        );
    }
}

// What the bundle must prove

#[test]
fn opening_folders_are_the_documents_folders() {
    let mut folder = Folder::new();
    let (alice, created) = (twin(&folder.alice), folder.created.clone());
    let other = make_root_plan(&mut TestRng(7), ORG, "ctr-other", &alice).writer_projection;
    for states in [vec![&created, &other], vec![&other]] {
        assert_refusal(
            judge_key(&mut folder, &alice, &states, &states, &[&created]),
            "object_mismatch",
            "do not match the opening link set",
        );
    }
}

#[test]
fn opening_folders_are_named_once() {
    let mut folder = Folder::new();
    let (alice, created) = (twin(&folder.alice), folder.created.clone());
    let shared = folder.shared_with_bob("read");
    let twice = [&created, &shared];
    let verdict = judge_key(&mut folder, &alice, &twice, &[&shared], &[&shared]);
    let says = "names a linked container more than once";
    assert_refusal(verdict, "duplicate_entry", says);
}

#[test]
fn opening_folders_belong_to_the_documents_organization() {
    let mut folder = Folder::new();
    let (alice, created) = (twin(&folder.alice), folder.created.clone());
    let abroad = UserActor::new(&mut TestRng(31), "org-2", "alice", "dev-a");
    let foreign = make_root_plan(&mut TestRng(8), "org-2", "ctr-root", &abroad).writer_projection;
    assert_refusal(
        judge_key(&mut folder, &alice, &[&foreign], &[&foreign], &[&created]),
        "object_mismatch",
        "crosses organizations",
    );
}

#[test]
fn opening_folders_are_not_older_than_the_document_says() {
    let mut folder = Folder::new();
    let (alice, created) = (twin(&folder.alice), folder.created.clone());
    let shared = folder.shared_with_bob("write");
    folder.document = link_document(&mut folder.rng, &shared, &alice, &FIRST_KEY, None);
    assert_refusal(
        judge_key(&mut folder, &alice, &[&created], &[&shared], &[&shared]),
        "rollback",
        "",
    );
}

#[test]
fn a_served_bundle_cites_only_folder_states_that_are_served_too() {
    let mut folder = Folder::new();
    let (alice, created) = (twin(&folder.alice), folder.created.clone());
    let shared = folder.shared_with_bob("read");
    for signed_at in [&shared, &created] {
        let spec = BundleSpec {
            signer: &alice,
            epoch: 1,
            key: &KEY,
            opening: &[signed_at],
            targets: &[&shared],
        };
        let mut projection = folder.serve(&spec, &[&created]);
        projection["documentManifestContainerPaths"] = json!([created["path"]]);
        assert_refusal(
            judge(&projection, &[&alice]),
            "missing_dependency",
            "document content-key bundle cites unavailable container manifest",
        );
    }
}

#[test]
fn a_key_is_wrapped_once_for_each_folder() {
    let mut folder = Folder::new();
    let (alice, created) = (twin(&folder.alice), folder.created.clone());
    let shared = folder.shared_with_bob("read");
    let mut twice = folder.serve_first_key();
    let targets = twice["contentKeyBundle"]["targets"].as_array_mut().unwrap();
    targets.push(targets[0].clone());
    assert_refusal(
        judge(&twice, &[&alice]),
        "duplicate_entry",
        "repeats a container target",
    );
    assert_refusal(
        judge_key(&mut folder, &alice, &[&created], &[], &[&shared]),
        "object_mismatch",
        "targets do not match its link set",
    );
}

#[test]
fn a_key_is_not_wrapped_for_a_state_before_the_one_it_was_signed_at() {
    let mut folder = Folder::new();
    let (alice, created) = (twin(&folder.alice), folder.created.clone());
    let shared = folder.shared_with_bob("read");
    assert_refusal(
        judge_key(&mut folder, &alice, &[&shared], &[&created], &[&shared]),
        "rollback",
        "does not descend from its signed manifest",
    );
}

#[test]
fn a_key_is_wrapped_to_the_folder_key_it_was_signed_for() {
    let mut folder = Folder::new();
    let (alice, created) = (twin(&folder.alice), folder.created.clone());
    let current = rekeyed(&created, &alice);
    assert_refusal(
        judge_key(&mut folder, &alice, &[&created], &[&current], &[&current]),
        "object_mismatch",
        "has another key than its signed manifest",
    );
}

#[test]
fn a_signature_covers_the_key_that_is_served() {
    let mut folder = Folder::new();
    let mut projection = folder.serve_first_key();
    projection["contentKeyBundle"]["signedBundle"]["contentKeyCommitment"] = json!("a".repeat(64));
    projection["contentKeyBundle"]["contentKeyCommitment"] = json!("a".repeat(64));
    let err = judge(&projection, &[&folder.alice]).unwrap_err();
    assert_eq!(
        keying_incident_code(&err),
        Some("signature_mismatch"),
        "{err}"
    );
}

#[test]
fn a_wrap_names_the_folder_state_whose_key_it_is_for() {
    let mut folder = Folder::new();
    let mut projection = folder.serve_first_key();
    let newer = rekeyed(&folder.created, &folder.alice)["path"].clone();
    projection["contentKeyBundle"]["targets"][0]["containerManifestHash"] =
        newer[0]["manifestHash"].clone();
    projection["documentManifestContainerPaths"]
        .as_array_mut()
        .unwrap()
        .push(newer);
    assert_refusal(
        judge(&projection, &[&folder.alice]),
        "object_mismatch",
        "does not match its signed manifest",
    );
}

#[test]
fn write_access_to_another_folder_does_not_count() {
    let mut folder = Folder::new();
    let (bob, shared) = (twin(&folder.bob), folder.shared_with_bob("read"));
    let own = make_root_plan(&mut TestRng(9), ORG, "ctr-own", &bob).writer_projection;
    assert_refusal(
        judge_access(&mut folder, &bob, &[&shared], &[&shared, &own], &[&shared]),
        "unauthorized",
        "signer lacks write access on any linked container",
    );
}

/// Alice may sign through her private folder alone. She still cannot name the
/// other folder as it was before the state that the document was linked at.
#[test]
fn no_folder_is_older_than_the_document_says_whichever_gives_access() {
    let mut folder = Folder::new();
    let (alice, created) = (twin(&folder.alice), folder.created.clone());
    let (_, private, shared) = folder.in_two_folders(&alice);
    let states = [&private, &created];
    assert_refusal(
        judge_access(
            &mut folder,
            &alice,
            &states,
            &[&private],
            &[&private, &shared],
        ),
        "rollback",
        "",
    );
}

#[test]
fn a_key_is_wrapped_for_the_folders_of_its_link_set_and_no_others() {
    let mut folder = Folder::new();
    let alice = twin(&folder.alice);
    let (first, private, shared) = folder.in_two_folders(&alice);
    let both = [&private, &shared];
    for (link_set, targets) in [(&folder.document, &both[1..]), (&first, &both[..])] {
        let spec = BundleSpec {
            signer: &alice,
            epoch: 1,
            key: &KEY,
            opening: &[&shared],
            targets,
        };
        let bundle = carried_key_bundle(&mut folder.rng, &first, &spec, link_set);
        let projection = document_projection(&folder.document, &both, &[], &bundle);
        assert_refusal(
            judge(&projection, &[&alice]),
            "object_mismatch",
            "targets do not match its link set",
        );
    }
}

// Honest bundles

#[test]
fn a_key_stays_good_when_its_folder_is_shared_without_a_new_key() {
    let mut folder = Folder::new();
    let (alice, created) = (twin(&folder.alice), folder.created.clone());
    let shared = folder.shared_with_bob("read");
    judge_key(&mut folder, &alice, &[&created], &[&created], &[&shared]).unwrap();
    judge_key(&mut folder, &alice, &[&created], &[&shared], &[&shared]).unwrap();
}

#[test]
fn a_key_stays_good_when_the_writer_who_made_it_is_removed() {
    let mut folder = Folder::new();
    let bob = twin(&folder.bob);
    let shared = folder.shared_with_bob("write");
    let current = folder.without_bob(&shared);
    judge_key(&mut folder, &bob, &[&shared], &[&shared], &[&current]).unwrap();
}

#[test]
fn a_member_may_make_the_first_key_of_a_document_in_a_shared_folder() {
    let mut folder = Folder::new();
    let (bob, shared) = (twin(&folder.bob), folder.shared_with_bob("write"));
    folder.document = link_document(&mut folder.rng, &shared, &bob, &KEY, None);
    judge_key(&mut folder, &bob, &[&shared], &[&shared], &[&shared]).unwrap();
}

#[test]
fn access_to_one_of_the_documents_folders_is_enough() {
    let mut folder = Folder::new();
    let (alice, bob) = (twin(&folder.alice), twin(&folder.bob));
    let (_, private, shared) = folder.in_two_folders(&alice);
    let both = [&private, &shared];
    judge_key(&mut folder, &bob, &both, &both, &both).unwrap();
}

/// Bob writes to a folder through its parent, and is then removed from the
/// parent. A device that never saw the old parent gets it from the server.
#[test]
fn a_writer_through_the_parent_folder_made_a_good_key_before_the_removal() {
    let mut folder = Folder::new();
    let (alice, bob) = (twin(&folder.alice), twin(&folder.bob));
    let parent = folder.shared_with_bob("write");
    let child = folder_in(&mut SplitMixRng(5), &parent, "ctr-child", &alice);
    folder.document = link_document(&mut folder.rng, &child, &alice, &FIRST_KEY, None);

    let new_parent = folder.without_bob(&parent);
    let moved = rebase_container_writer_projection(&child, &new_parent).unwrap();
    let current = rekeyed(&moved, &alice);
    judge_key(&mut folder, &bob, &[&child], &[&child], &[&current]).unwrap();

    assert_refusal(
        judge_key(&mut folder, &bob, &[&current], &[&current], &[&current]),
        "unauthorized",
        "signer lacks write access on any linked container",
    );
}

/// The team's policy once it has `members`, after Bob was its only one.
fn later_policy(of: &GroupPrincipalPolicyRef, members: &[&str]) -> GroupPrincipalPolicyRef {
    GroupPrincipalPolicyRef {
        version: 2,
        state_hash: "c".repeat(64),
        member_user_ids: members.iter().map(|it| (*it).to_owned()).collect(),
        historical_heads: vec![HistoricalGroupPrincipalHead {
            version: of.version,
            key_epoch: of.key_epoch,
            state_hash: of.state_hash.clone(),
            key_fingerprint: of.key_fingerprint.clone(),
            member_user_ids: of.member_user_ids.clone(),
            member_identities: of.member_identities.clone(),
        }],
        ..of.clone()
    }
}

#[test]
fn membership_in_a_group_counts_as_it_was_when_the_folder_cited_it() {
    for (members, level, good) in [
        (["bob"], "write", true),
        (["bob"], "read", false),
        (["carol"], "write", false),
    ] {
        let mut folder = Folder::new();
        let (alice, bob) = (twin(&folder.alice), twin(&folder.bob));
        let (team, _, _) = make_group_policy(&mut TestRng(61), "team", &members);
        let recipient = ContainerShareRecipient::Group {
            policy: &team,
            access_level: level,
        };
        let (created, rng) = (folder.created.clone(), &mut folder.rng);
        let (shared, _) = share_container_to(rng, &created, &alice, &recipient, SIGNED_AT);
        let spec = BundleSpec {
            signer: &bob,
            epoch: 1,
            key: &KEY,
            opening: &[&shared],
            targets: &[&shared],
        };
        let projection = folder.serve(&spec, &[&shared]);
        // The group changed since: the members it has now are the other way round.
        let now = if good { ["carol"] } else { ["bob"] };
        let policies = StringMap::from([("team".to_owned(), later_policy(&team, &now))]);
        let result = judge_with(&projection, &signer_keys_for(&[&alice, &bob]), &policies);
        if good {
            result.unwrap();
        } else {
            assert_refusal(result, "unauthorized", "signer lacks write access");
        }
    }
}

#[test]
fn a_key_stays_good_when_the_device_that_made_it_is_removed() {
    let chain = build_chain_fixture();
    let mut keys = TestRng(31);
    let mut alice = UserActor::new(&mut keys, ORG, "alice", "dev-a");
    alice.author.signer_device_id = device_signer_name(chain.d1_id, &chain.h1).unwrap();
    alice.author.signer_public_key = chain.first_pub.clone();
    alice.author.signer_secret_key = zeroize::Zeroizing::new(chain.first_secret.clone());
    let mut folder = Folder::of(alice, UserActor::new(&mut keys, ORG, "bob", "dev-b"));
    let projection = folder.serve_first_key();

    let mut exec = DefaultSyncLaneExecutor::new(
        folder.bob.author.clone(),
        folder.bob.caller_keys(),
        "documents",
        7,
    );
    for synced in [&chain.synced_v1, &chain.synced_v2_to_v3] {
        exec.register_synced_user_chain(&chain.root_pub, synced)
            .unwrap();
    }
    verify_document_writer_projection(
        DocumentProjectionWire::from_wire(&projection),
        exec.signer_public_keys(),
        &StringMap::new(),
    )
    .unwrap();
}

/// A key got the private folder with no new signature. Then the folder was taken
/// out, got a new key of its own, and was linked again under a later key.
#[test]
fn an_older_key_stays_good_when_a_folder_was_unlinked_and_linked_again() {
    let mut folder = Folder::new();
    let alice = twin(&folder.alice);
    let (first, private, shared) = folder.in_two_folders(&alice);
    let spec = BundleSpec {
        signer: &alice,
        epoch: 1,
        key: &KEY,
        opening: &[&shared],
        targets: &[&private, &shared],
    };
    let bundle = carried_key_bundle(&mut folder.rng, &first, &spec, &folder.document);
    let rng = &mut folder.rng;
    let alone = unlink_document(rng, &private, &alice, &folder.document);
    let changed = rekeyed(&private, &alice);
    let again = link_document(rng, &changed, &alice, &FIRST_KEY, Some(&alone));
    let projection = document_projection(&again, &[&changed, &shared], &[], &bundle);
    judge(&projection, &[&alice]).unwrap();
}
