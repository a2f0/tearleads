//! What this device refuses in the answer to its own change, and in a folder that the server
//! shows. Each case breaks one thing, and names the check that has to see it.

#![allow(clippy::unwrap_used)]

use std::fmt::Debug;

use serde_json::{Value, json};
use tearleads_core::canonical::StringMap;

use super::ack_verify::expected_targets_json;
use super::projection_verify::parse::ManifestBundleSliceWire;
use super::projection_verify::verify_container_writer_projection;
use super::{
    ContainerMutationAckSliceWire, ContainerMutationAckWire, ContainerProjectionWire,
    match_acknowledged_mutations_by_container_id, parse_and_verify_container_mutation_ack,
    parse_and_verify_container_recite_ack, parse_and_verify_container_rotation_ack,
};
use crate::sync::SyncError;
use crate::sync::crypto_kek_wrap::compute_container_kek_recipient_target_hash;
use crate::sync::tests::fixtures::served_folder::{accept_change, change_ack};
use crate::sync::tests::sync_container_test_helpers::{
    ContainerCtxBundle, alice_root, make_child_plan, make_rekey_plan, make_root_plan,
};
use crate::test_support::TestRng;

const FOLDER: (&str, &str) = ("ctr-folder", "meta-folder");

fn other_hash() -> Value {
    json!("0".repeat(64))
}

/// `good` with another value in this field.
fn with(good: &Value, field: &str, value: Value) -> Value {
    let mut changed = good.clone();
    let place = changed.pointer_mut(field).unwrap();
    assert_ne!(*place, value, "{field}");
    *place = value;
    changed
}

fn assert_refused<T: Debug>(read: Result<T, SyncError>, why: &str, case: &str) {
    let refused = read.unwrap_err().to_string();
    assert!(refused.contains(why), "{case}: {refused}");
}

#[test]
fn an_answer_to_something_else_than_the_change_is_refused() {
    let mut rng = TestRng(41);
    let (bundle, root) = alice_root(&mut rng);
    let (ctx, keks) = (bundle.ctx(), StringMap::new());
    let folder = make_child_plan(&mut rng, &root.writer_projection, FOLDER, &ctx, &keks).unwrap();
    let rekey = make_rekey_plan(&mut rng, &folder.writer_projection, &ctx, &keks);
    let good = change_ack(&rekey.request, Some(&folder.writer_projection));
    let read = |head, answer: &Value| {
        let answer = ContainerMutationAckWire::from_wire(answer);
        parse_and_verify_container_mutation_ack(head, answer)
    };
    assert!(read(&rekey.head, &good).is_ok());

    let [folder_is, manifest_is, key_is, hash_is, keyring_is] = [
        "object identity or systemSlot mismatch",
        "manifest head mismatch",
        "KEK identity mismatch",
        "KEK commitment mismatch",
        "keyring does not match its signed event",
    ];
    for (field, value, why) in [
        ("/containerId", json!("ctr-other"), folder_is),
        ("/organizationId", json!("org-other"), folder_is),
        ("/parentId", json!("ctr-other"), folder_is),
        ("/systemSlot", json!("trash"), folder_is),
        ("/manifestHead/epoch", json!(7), manifest_is),
        ("/manifestHead/manifestHash", other_hash(), manifest_is),
        ("/eventHash", other_hash(), manifest_is),
        (
            "/containerKek/containerKeyEpochId",
            json!("key-other"),
            key_is,
        ),
        ("/containerKek/containerKeyEpoch", json!(7), key_is),
        (
            "/containerKek/parentContainerKeyEpochId",
            json!("key-other"),
            key_is,
        ),
        ("/containerKek/keyEpochHash", other_hash(), hash_is),
        ("/containerKek/keyTargetHash", other_hash(), hash_is),
        ("/containerKek/keyringHash", other_hash(), keyring_is),
    ] {
        assert_refused(read(&rekey.head, &with(&good, field, value)), why, field);
    }

    // A change that makes no new key keeps the keyring of the folder, or that it has none.
    let mut no_keyring = rekey.head.clone();
    let _ = no_keyring
        .body
        .as_object_mut()
        .unwrap()
        .remove("keyringHash");
    no_keyring.previous_keyring = None;
    let why = "added a keyring to an unchanged epoch";
    assert_refused(read(&no_keyring, &good), why, "added");

    let good = change_ack(&folder.request, None);
    let added = with(&good, "/containerKek/keyringHash", other_hash());
    assert_refused(
        read(&folder.head, &added),
        "must be null exactly at epoch 1",
        "added to the first key",
    );
    let mut had_keyring = folder.head.clone();
    had_keyring.previous_keyring = Some(rekey.request["keyring"].clone());
    assert_refused(
        read(&had_keyring, &good),
        "dropped its unchanged keyring",
        "dropped",
    );
}

/// A recitation makes no new key, so its answer is only about the folder and the manifest.
#[test]
fn an_answer_to_something_else_than_the_recitation_is_refused() {
    let mut rng = TestRng(44);
    let (_, root) = alice_root(&mut rng);
    let mut good = change_ack(&root.request, None);
    let _ = good
        .as_object_mut()
        .unwrap()
        .remove("containerKek")
        .unwrap();
    let read = |answer: &Value| {
        let answer = ContainerMutationAckWire::from_wire(answer);
        parse_and_verify_container_recite_ack(&root.head, answer)
    };
    assert!(read(&good).is_ok());
    for (field, value) in [
        ("/containerId", json!("ctr-other")),
        ("/manifestHead/manifestHash", other_hash()),
    ] {
        let answer = with(&good, field, value);
        assert_refused(read(&answer), "does not match the signed plan", field);
    }
}

/// A new key of a folder can come with one of the folder below it.
#[test]
fn an_answer_has_to_speak_of_each_folder_that_got_a_key() {
    let mut rng = TestRng(42);
    let (bundle, root) = alice_root(&mut rng);
    let (ctx, keks) = (bundle.ctx(), StringMap::new());
    let root = root.writer_projection;
    let folder = make_child_plan(&mut rng, &root, FOLDER, &ctx, &keks).unwrap();
    let folder = folder.writer_projection;
    let above = make_rekey_plan(&mut rng, &root, &ctx, &keks);
    let below = make_rekey_plan(&mut rng, &folder, &ctx, &keks);
    let read = |carried: &[&Value]| {
        let mut answer = change_ack(&above.request, Some(&root));
        answer["containerRekeys"] = json!(carried);
        let heads = std::slice::from_ref(&below.head);
        let answer = ContainerMutationAckWire::from_wire(&answer);
        parse_and_verify_container_rotation_ack(&above.head, heads, answer)
    };
    let good = change_ack(&below.request, Some(&folder));
    assert!(read(&[&good]).is_ok());
    assert_refused(read(&[]), "batch is incomplete", "none");
    assert_refused(read(&[&good, &good]), "batch is incomplete", "twice");
    let other = with(&good, "/manifestHead/manifestHash", other_hash());
    assert_refused(read(&[&other]), "manifest head mismatch", "another change");
}

#[test]
fn a_list_of_answers_has_to_have_one_for_each_change() {
    let mut rng = TestRng(45);
    let (bundle, root) = alice_root(&mut rng);
    let other = make_root_plan(&mut rng, "org-1", "ctr-other", &bundle.alice);
    let heads = [root.head, other.head];
    let [one, two] = [&root.request, &other.request].map(|request| change_ack(request, None));
    let read = |heads: &_, answers: &[Value]| {
        let answers = ContainerMutationAckSliceWire::from_wire(answers);
        match_acknowledged_mutations_by_container_id(heads, answers, "Test")
    };
    let matched = read(&heads, &[two.clone(), one.clone()]).unwrap();
    assert_eq!(matched[0].head.container_id, "ctr-root");

    let mut nameless = two.clone();
    let _ = nameless.as_object_mut().unwrap().remove("containerId");
    let unknown = with(&two, "/containerId", json!("ctr-unknown"));
    for (answers, why) in [
        (vec![one.clone()], "mismatched containerMutations ack count"),
        (
            vec![one.clone(), nameless],
            "ack missing non-empty containerId",
        ),
        (
            vec![one.clone(), unknown],
            "unexpected ack containerId ctr-unknown",
        ),
        (
            vec![one.clone(), one.clone()],
            "duplicate ack containerId ctr-root",
        ),
    ] {
        assert_refused(read(&heads, &answers), why, why);
    }
    let [head, _] = heads;
    let twice = read(&[head.clone(), head], &[one.clone(), one]);
    assert_refused(
        twice,
        "duplicate planned containerId ctr-root",
        "one folder twice",
    );
}

/// A folder below the root folder that got a new key, as the server shows it.
fn rekeyed_folder(rng: &mut TestRng) -> (ContainerCtxBundle, Value) {
    let (bundle, root) = alice_root(rng);
    let (ctx, keks) = (bundle.ctx(), StringMap::new());
    let plan = make_child_plan(rng, &root.writer_projection, FOLDER, &ctx, &keks).unwrap();
    let mut folder = plan.writer_projection;
    let rekey = make_rekey_plan(rng, &folder, &ctx, &keks);
    let _ = accept_change(&mut folder, &rekey.request);
    (bundle, folder)
}

/// Reads `folder`. The root folder of `good` stays known if `folder` does not show it.
fn read_folder(bundle: &ContainerCtxBundle, good: &Value, folder: &Value) -> Result<(), SyncError> {
    let history = [good["path"][0].clone()];
    verify_container_writer_projection(
        ContainerProjectionWire::from_wire(folder),
        ManifestBundleSliceWire::from_wire(&history),
        &bundle.signer_keys,
        &bundle.group_policies,
    )
}

#[test]
fn a_folder_that_does_not_follow_from_its_signed_changes_is_refused() {
    let (bundle, good) = rekeyed_folder(&mut TestRng(43));
    let read = |folder: &Value| read_folder(&bundle, &good, folder);
    read(&good).unwrap();

    let root_kek = good["containerKeks"][0].clone();
    for (field, value, why) in [
        (
            "/containerId",
            json!("ctr-other"),
            "containerId disagrees with verified leaf",
        ),
        (
            "/organizationId",
            json!("org-other"),
            "organizationId disagrees with verified path",
        ),
        (
            "/containerKeks",
            json!([root_kek]),
            "containerKeks length must match path",
        ),
        (
            "/path/1/event/eventHash",
            other_hash(),
            "bundle eventHash mismatch",
        ),
        (
            "/path/1/state/previousManifestHash",
            other_hash(),
            "disagrees with signed event",
        ),
        (
            "/path/1/state/organizationId",
            json!("org-other"),
            "disagrees with signed event",
        ),
        (
            "/path/1/state/metadataDocumentId",
            json!("meta-other"),
            "core derived state",
        ),
        (
            "/containerKeks/1/containerKeyEpochId",
            json!("key-other"),
            "disagrees with verified manifest state",
        ),
        (
            "/containerKeks/1/keyEpochHash",
            other_hash(),
            "keyEpochHash mismatch",
        ),
        (
            "/containerKeks/1/parentContainerKeyEpochId",
            json!("key-other"),
            "keyEpoch identity or parentContainerKeyEpochId mismatch",
        ),
        (
            "/containerKeks/1/keyTargetHash",
            other_hash(),
            "keyTargetHash disagrees with wraps",
        ),
        (
            "/containerKeks/1/recipientTargets",
            json!([]),
            "recipientTargets disagrees with keyTargetHash",
        ),
        (
            "/containerKeks/1/wraps/0/containerKeyEpochId",
            json!("key-other"),
            "cites wrong containerKeyEpochId",
        ),
    ] {
        assert_refused(read(&with(&good, field, value)), why, field);
    }

    let wraps = good["containerKeks"][1]["wraps"].as_array().unwrap();
    let above = wraps
        .iter()
        .position(|wrap| wrap["recipientKind"] == "container")
        .unwrap();
    let field = format!("/containerKeks/1/wraps/{above}/recipientKeyEpochId");
    let other = with(&good, &field, json!("key-other"));
    assert_refused(read(&other), "parent wrap for ctr-folder disagrees", &field);

    // The server leaves one of the recipients out, and gives the hash that fits.
    let mut fewer = good.clone();
    let level = &mut fewer["containerKeks"][1];
    let _ = level["wraps"].as_array_mut().unwrap().pop().unwrap();
    let targets = expected_targets_json(level["wraps"].as_array().unwrap()).unwrap();
    let fitting = compute_container_kek_recipient_target_hash(&json!(targets)).unwrap();
    level["keyTargetHash"] = json!(fitting);
    assert_refused(read(&fewer), "wraps recipient set disagrees", "a recipient");
}

#[test]
fn a_folder_that_is_shown_in_another_place_is_refused() {
    let mut rng = TestRng(46);
    let (bundle, good) = rekeyed_folder(&mut rng);
    let read = |folder: &Value| read_folder(&bundle, &good, folder);
    let mut alone = good.clone();
    for list in ["path", "containerKeks"] {
        let _ = alone[list].as_array_mut().unwrap().remove(0);
    }
    let why = "root carries unexpected parentContainerId";
    assert_refused(read(&alone), why, "without its root folder");

    // In another root folder, of the same or of another organization.
    for (organization, why) in [
        ("org-1", "linkage mismatch"),
        ("org-2", "multiple organizations"),
    ] {
        let other = make_root_plan(&mut rng, organization, "ctr-other", &bundle.alice);
        let mut moved = good.clone();
        for list in ["path", "containerKeks"] {
            moved[list][0] = other.writer_projection[list][0].clone();
        }
        assert_refused(read(&moved), why, organization);
    }
}
