//! A folder in the folder that a key change left out. Bob opens the folder above with
//! the key that it still has, and everything that hangs on that key with it.

use tearleads_client::repos::verified_manifests::{
    VerifiedAccessManifestBundle, write_verified_manifest_bundles,
};
use tearleads_engine::sync::crypto_kek::{
    compute_container_kek_material_id, derive_container_kek_wrapping_key_pair,
};
use tearleads_engine::sync::mutations::{AccessEventSignInput, sign_access_event};
use tearleads_engine::sync::projections_wire::compute_access_manifest_bundle_digest;

use super::*;

/// The folder `id`, which Alice has made in the folder `above`.
pub(crate) fn folder_in(
    host: &NativeCallbackHost,
    above: (&str, &ContainerFixture),
    id: &str,
    alice: &LiveActor,
) -> Value {
    let made = container(host, id, Some(above), None, alice);
    let mut folder = made.proj_wire;
    let mut path = above.1.above.clone();
    path.extend([above.1.bundle.clone(), made.bundle]);
    folder["path"] = Value::Array(path);
    folder["policyEvidence"] = json!({ "organizationPayloads": [] });
    folder
}

/// Signs a `container.delete` proof for `folder` by `deleter` and wraps it as a
/// server `404 container_not_found` batch item.
pub(crate) fn deletion_proof(
    host: &NativeCallbackHost,
    folder: &Value,
    deleter: &LiveActor,
) -> Value {
    let id = folder["containerId"].as_str().unwrap();
    let path = folder["path"].as_array().unwrap().iter();
    let hash_of = |state: &Value| state["manifestHash"].as_str().unwrap().to_owned();
    let hashes: Vec<String> = path.map(hash_of).collect();
    let mut sorted = hashes.clone();
    sorted.sort_unstable();
    let body = json!({
        "eventType": "container.delete",
        "authorizingContainerManifestHashes": hashes,
    });
    let input = AccessEventSignInput {
        object_kind: "container",
        object_id: id,
        organization_id: ORG_ID,
        event_type: "container.delete",
        previous_manifest_hash: hashes.last().map(String::as_str),
        dependency_manifest_hashes: &sorted,
        body: &body,
        event_id: "00000000-0000-4000-8000-0000000000d1",
        signed_at: NOW_ISO,
    };
    let mut rng = HostRng::new(host);
    let signed = sign_access_event(&mut rng, &input, &deleter.author).unwrap();
    let mut answer = served(folder);
    let folder = answer["results"][0]["projection"].take();
    let levels = folder["containerKeks"].as_array().unwrap().iter();
    let earlier = levels.flat_map(|it| it["containerManifestHistory"].as_array().unwrap());
    let mut gone = failed(id, 404, "container_not_found");
    answer["results"][0] = gone["results"][0].take();
    answer["results"][0]["deletion"] = json!({
        "organizationId": ORG_ID, "event": signed.event, "body": body,
        "path": folder["path"], "containerManifestHistory": earlier.collect::<Vec<_>>(),
    });
    answer
}

impl SharedFolder {
    /// Alice has a folder in the group's folder and shares it with Members. Then Bob
    /// leaves the group, and the server says that both folders are gone: one that it
    /// still shows would contradict it. Returns the keys that Bob has kept.
    fn with_a_folder_below() -> (Self, [SecretKey; 2]) {
        let mut shared = Self::new();
        shared.commit_with_the_folder("addUserToGroup", &add_bob());
        let alice = live_actor(&shared.groups.fx.alice, ORG_ID);
        let bob = shared.keys_of_bob();
        shared.below = Some(shared.make_folder_below(&alice));

        shared.share_the_folder_below();
        shared.close_home();
        let below = shared.below.take();
        let _ = shared.commit_without_the_folder("removeUserFromGroup", &remove_bob());
        shared.below = below;
        (shared, bob)
    }

    /// The first grant in the folder below, for Members.
    pub(crate) fn share_the_folder_below(&mut self) {
        let commit = self.change_grant("setGrant", "read");
        assert!(commit.url.ends_with("/policy-commit"), "{}", commit.url);
        let state = self.state_below();
        let _ = self.accept(&commit, &[&state]);
        let _ = self.change_folder(change_of(BELOW_ID, &commit, "groupPolicy"));
    }

    /// Commits a change of the group's members, which gives the folder a new key as well.
    pub(crate) fn commit_with_the_folder(&mut self, operation: &str, change: &Value) {
        let asked = self.groups.ask(operation, change);
        let commit = self.next_change(asked);
        let [folder, _] = self.states();
        let _ = self.accept(&commit, &[&folder]);
        let _ = self.change_folder(change_of(CONTAINER_ID, &commit, "groupPolicy"));
    }

    pub(crate) fn make_folder_below(&self, alice: &LiveActor) -> Value {
        let (bundle, kek) = (
            &self.folder["path"][LEVEL],
            &self.folder["containerKeks"][LEVEL],
        );
        let path = self.folder["path"].as_array().unwrap();
        let hashes: Vec<&Value> = path.iter().map(|state| &state["manifestHash"]).collect();
        let text = |value: &Value| value.as_str().unwrap().to_owned();
        let above = ContainerFixture {
            manifest_hash: text(&bundle["manifestHash"]),
            key_epoch_id: text(&kek["containerKeyEpochId"]),
            key_pk_b64: text(&bundle["state"]["containerKeyPublicKey"]),
            bundle: bundle.clone(),
            above: path[..LEVEL].to_vec(),
            proj_wire: json!({
                "path": hashes, "containerKeks": self.folder["containerKeks"],
            }),
            signers: self.groups.container.signers.clone(),
        };
        let above = (CONTAINER_ID, &above);
        folder_in(&self.groups.host, above, BELOW_ID, alice)
    }

    /// Asks for a change of what Members may do in the folder below.
    fn change_grant(&mut self, operation: &str, level: &str) -> Change {
        let grant = json!({
            "groupId": MEMBER_GRP, "containerId": BELOW_ID, "accessLevel": level,
        });
        let asked = self.groups.ask(operation, &grant);
        self.next_change(asked)
    }

    /// As [`Self::change_grant`], up to the commit. Returns it with the folders that got
    /// a new key before it, in order.
    fn commit_grant(&mut self, operation: &str, level: &str) -> (Change, Vec<Value>) {
        let mut asked = self.change_grant(operation, level);
        let mut renewed = Vec::new();
        while asked.url.ends_with("/rekey") {
            renewed.push(asked.body["event"]["objectId"].clone());
            asked = self.take_new_key(&asked);
        }
        assert!(asked.url.ends_with("/policy-commit"), "{}", asked.url);
        (asked, renewed)
    }

    pub(crate) fn state_below(&self) -> Value {
        self.below.as_ref().unwrap()["path"][LEVEL + 1]["state"].clone()
    }

    /// Whether Bob reads the key below that `commit` sends, if the folder above is as it
    /// was in `above`. What he has read of it stays with him.
    fn bob_reads_what_is_sent(
        &mut self,
        keys: &[SecretKey],
        above: &Value,
        commit: &Change,
    ) -> bool {
        let now = std::mem::replace(&mut self.folder, above.clone());
        let change = change_of(BELOW_ID, commit, "groupPolicy");
        let read = self.read_by_bob(keys, &change["wraps"], &change["keyEpoch"]["keyEpoch"]);
        self.folder = now;
        read.map(|id| assert_eq!(change["keyEpoch"]["id"], id))
            .is_some()
    }

    /// The id of the folder key below that Bob reads out of `wraps`. He opens the folder
    /// above with one of `keys`, and everything that was wrapped for its key with that.
    fn read_by_bob(&self, keys: &[SecretKey], wraps: &Value, epoch: &Value) -> Option<String> {
        let above = &self.folder["containerKeks"][LEVEL]["wraps"];
        let mut held = keys.to_vec();
        for key in opened_with(keys, above) {
            let pair = derive_container_kek_wrapping_key_pair(CONTAINER_ID, &key).unwrap();
            held.push((hex_lower(&sha256_bytes(&pair.public_key)), pair.secret_key));
        }
        let key = opened_with(&held, wraps).pop()?;
        let epoch = u32::try_from(epoch.as_u64().unwrap()).unwrap();
        Some(compute_container_kek_material_id(BELOW_ID, epoch, &key).unwrap())
    }
}

/// The device has read the folder that `projection` ends at, as sync does.
fn hold_signed_state(host: &NativeCallbackHost, projection: &Value) {
    let bundle = &projection["path"].as_array().unwrap().last().unwrap();
    let text = |value: &Value| value.as_str().unwrap().to_owned();
    let row = VerifiedAccessManifestBundle {
        manifest_hash: text(&bundle["manifestHash"]),
        organization_id: ORG_ID.to_owned(),
        object_kind: "container".to_owned(),
        object_id: text(&bundle["state"]["containerId"]),
        epoch: bundle["state"]["epoch"].as_i64().unwrap(),
        bundle_json: bundle.to_string(),
        bundle_digest: compute_access_manifest_bundle_digest(bundle).unwrap(),
        verified_at: NOW_ISO.to_owned(),
    };
    write_verified_manifest_bundles(&mut HostStoragePort::new(host), &[row], NOW_ISO).unwrap();
}

/// The group has Bob and the folder, and the device holds the folder below.
fn with_a_held_folder_below() -> SharedFolder {
    let mut shared = SharedFolder::new();
    shared.commit_with_the_folder("addUserToGroup", &add_bob());
    let alice = live_actor(&shared.groups.fx.alice, ORG_ID);
    shared.below = Some(shared.make_folder_below(&alice));
    shared.share_the_folder_below();
    store_folder(&shared.groups.host, HOME_ID, None, None);
    let home = json!({ "path": [shared.folder["path"][0]] });
    hold_signed_state(&shared.groups.host, &home);
    store_folder(&shared.groups.host, BELOW_ID, Some(CONTAINER_ID), None);
    assert_eq!(shared.signed_again, 0);
    shared
}

/// It was signed for the folder above as that was before.
#[test]
fn a_folder_below_is_signed_again_after_a_change_of_the_group() {
    let mut shared = with_a_held_folder_below();
    shared.commit_with_the_folder("removeUserFromGroup", &remove_bob());
    assert_eq!(shared.signed_again, 1);
}

/// The server has the change by then.
#[test]
fn a_change_of_the_group_stands_whatever_becomes_of_a_folder_below() {
    // The first one confirms something else than what the device signed.
    for answer in [(200, "none"), (401, "unauthorized"), (500, "internal")] {
        let mut shared = with_a_held_folder_below();
        shared.answer_below = answer;
        let known = known_keys(&shared.groups.state);
        shared.commit_with_the_folder("removeUserFromGroup", &remove_bob());
        assert_eq!(shared.signed_again, 1, "{answer:?}");
        assert!(known_keys(&shared.groups.state) > known, "{answer:?}");
    }
}

/// The folder below keeps its key in the commit, so both get a new one before it.
#[test]
fn a_folder_below_gets_no_key_that_hangs_on_one_bob_has() {
    let (mut shared, keys) = SharedFolder::with_a_folder_below();
    let before = shared.folder.clone();
    let old = shared.below.as_ref().unwrap()["containerKeks"][LEVEL + 1].clone();
    let read = shared.read_by_bob(&keys, &old["wraps"], &old["containerKeyEpoch"]);
    assert_eq!(read.as_deref(), old["containerKeyEpochId"].as_str());

    let (commit, renewed) = shared.commit_grant("setGrant", "write");
    assert!(!shared.bob_reads_what_is_sent(&keys, &before, &commit));
    assert_eq!(renewed, [CONTAINER_ID, BELOW_ID]);
}

/// Nothing was deleted. Bob has left the group, and the folder got a new key at once. The
/// one below gets its own with the next change there, which is its first grant.
#[test]
fn a_folder_below_gets_its_new_key_before_it_is_shared_for_the_first_time() {
    let mut shared = SharedFolder::new();
    shared.commit_with_the_folder("addUserToGroup", &add_bob());
    let bob = shared.keys_of_bob();
    let alice = live_actor(&shared.groups.fx.alice, ORG_ID);
    shared.below = Some(shared.make_folder_below(&alice));
    let before = shared.folder.clone();
    shared.commit_with_the_folder("removeUserFromGroup", &remove_bob());

    let (commit, renewed) = shared.commit_grant("setGrant", "read");
    assert_eq!(renewed, [BELOW_ID]);
    assert!(!shared.bob_reads_what_is_sent(&bob, &before, &commit));
    assert_eq!(shared.incidents(), 0);
}

/// The folder below is shared already, so an honest server would have asked for its new
/// key together with the one of the folder above. This one did not, and refuses it now.
#[test]
fn a_shared_folder_below_is_not_shared_further_without_its_new_key() {
    let mut shared = SharedFolder::new();
    shared.commit_with_the_folder("addUserToGroup", &add_bob());
    let alice = live_actor(&shared.groups.fx.alice, ORG_ID);
    shared.below = Some(shared.make_folder_below(&alice));
    shared.share_the_folder_below();
    shared.commit_with_the_folder("removeUserFromGroup", &remove_bob());

    let Change { id, url, body } = shared.change_grant("setGrant", "write");
    assert!(url.ends_with("/rekey"), "{url}");
    assert_eq!(body["event"]["objectId"], BELOW_ID);
    let refusal = json!({ "error": "not now", "code": "forbidden" });
    let Groups { host, state, .. } = &mut shared.groups;
    let refused = deliver_json(host, state, id, 403, &refusal);
    assert_eq!(refused["activeHttpRequestIds"], json!([]), "{refused}");
    assert_eq!(refused["lastWorkflowResult"]["ok"], false, "{refused}");
}

/// The commit itself gives the folder below a new key, for the key of the folder above.
#[test]
fn a_new_key_in_the_commit_does_not_hang_on_one_bob_has() {
    let (mut shared, keys) = SharedFolder::with_a_folder_below();
    let before = shared.folder.clone();
    let (commit, renewed) = shared.commit_grant("revokeGrant", "read");
    let change = change_of(BELOW_ID, &commit, "groupPolicy");
    assert_eq!(change["event"]["eventType"], "container.revoke");
    assert!(!shared.bob_reads_what_is_sent(&keys, &before, &commit));
    assert_eq!(renewed, [CONTAINER_ID]);
}

/// Alice may not renew the folder above, and takes the one below away from Members all
/// the same. Bob still comes in from above, until somebody renews that folder: then the
/// one below gets another new key in the same run.
#[test]
fn a_removal_that_goes_ahead_is_completed_with_the_folder_above() {
    let (mut shared, keys) = SharedFolder::with_a_folder_below();
    let alice = live_actor(&shared.groups.fx.alice, ORG_ID);
    let members = [shared.group_key(MEMBER_GRP, &alice)];
    let opened_by_members = |wraps: &Value| opened_with(&members, wraps).len();
    let old = &shared.below.as_ref().unwrap()["containerKeks"][LEVEL + 1]["wraps"];
    assert_eq!(opened_by_members(old), 1);

    shared.refusal = Some((403, "forbidden"));
    let above = shared.folder.clone();
    let (removal, renewed) = shared.commit_grant("revokeGrant", "read");
    assert!(renewed.is_empty(), "{renewed:?}");
    let change = change_of(BELOW_ID, &removal, "groupPolicy");
    assert_eq!(opened_by_members(&change["wraps"]), 0);
    assert!(shared.bob_reads_what_is_sent(&keys, &above, &removal));
    let state = shared.state_below();
    let _ = shared.accept(&removal, &[&state]);
    let _ = shared.change_folder(change);

    shared.refusal = None;
    let (commit, renewed) = shared.commit_grant("setGrant", "read");
    assert_eq!(renewed, [CONTAINER_ID, BELOW_ID]);
    for above in [above, shared.folder.clone()] {
        assert!(!shared.bob_reads_what_is_sent(&keys, &above, &commit));
    }
}

/// Alice may only change the folder below. Somebody else has to renew the one above.
#[test]
fn a_folder_above_that_is_not_hers_stops_a_grant_but_no_removal() {
    for (operation, level) in [("setGrant", "write"), ("revokeGrant", "read")] {
        let (mut shared, _) = SharedFolder::with_a_folder_below();
        shared.refusal = Some((403, "forbidden"));
        let grant = json!({
            "groupId": MEMBER_GRP, "containerId": BELOW_ID, "accessLevel": level,
        });
        let mut step = shared.groups.ask(operation, &grant);
        let mut queries = 0_usize;
        while step["activeHttpRequestIds"] != json!([]) {
            let (id, _, url, body) = first_http(&step);
            if url.ends_with("/policy-commit") {
                break;
            }
            assert!(url.ends_with("/writer-projections/query"), "{url}");
            queries += 1;
            let answer = shared.read(&body["containerIds"]);
            let Groups { host, state, .. } = &mut shared.groups;
            step = deliver_json(host, state, id, 200, &answer);
        }
        let is_removal = operation == "revokeGrant";
        assert_eq!(
            step["activeHttpRequestIds"] != json!([]),
            is_removal,
            "{step}"
        );
        if is_removal {
            // One query for the folder below, one for the inaccessible folder above,
            // and no wasted re-read when nothing above was renewed.
            assert_eq!(queries, 2);
        } else {
            assert_eq!(step["lastWorkflowResult"]["ok"], false, "{step}");
        }
    }
}

/// A missing second factor stops the whole removal rather than leaving the folder above
/// behind.
#[test]
fn two_factor_required_on_the_folder_above_stops_the_removal() {
    let (mut shared, _) = SharedFolder::with_a_folder_below();
    let grant = json!({
        "groupId": MEMBER_GRP, "containerId": BELOW_ID, "accessLevel": "read",
    });
    let mut step = shared.groups.ask("revokeGrant", &grant);
    let mut saw_rekey = false;
    while step["activeHttpRequestIds"] != json!([]) {
        let (id, _, url, body) = first_http(&step);
        if url.ends_with("/rekey") {
            saw_rekey = true;
            let refusal = json!({ "error": "2fa", "code": "organization_two_factor_required" });
            let Groups { host, state, .. } = &mut shared.groups;
            step = deliver_json(host, state, id, 403, &refusal);
            break;
        }
        assert!(url.ends_with("/writer-projections/query"), "{url}");
        let answer = shared.read(&body["containerIds"]);
        let Groups { host, state, .. } = &mut shared.groups;
        step = deliver_json(host, state, id, 200, &answer);
    }
    assert!(saw_rekey);
    assert_eq!(step["activeHttpRequestIds"], json!([]), "{step}");
    assert_eq!(step["lastWorkflowResult"]["ok"], false, "{step}");
}
