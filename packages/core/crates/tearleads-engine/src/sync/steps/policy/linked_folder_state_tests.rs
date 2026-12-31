//! A document key is wrapped for the folders that the server names. It may serve
//! one at a state from before somebody was removed, whose key that person still
//! has. A device that knows better has to refuse it, in whichever list it comes.
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use serde_json::{Value, json};
use tearleads_client::repos::checkpoints::get_access_manifest_checkpoint;
use tearleads_core::canonical::StringMap;

use crate::sync::tests::sync_container_query_helpers::share_container_at;
use crate::sync::tests::sync_container_test_helpers::{SplitMixRng, UserActor, make_root_plan};
use crate::test_support::{TestRng, seed_founder};

use super::linked_folder_paths;
use crate::sync::crawl::cited_paths::{CitedContainerEntriesRef, CitedContainerEntryRef};
use crate::sync::crawl::cited_paths_floors::descends_from;
use crate::sync::document_link_set::DocumentLinkSetOp;
use crate::sync::keys::content_key_signer_device::{Device, Pass};
use crate::sync::keys::content_key_signer_fixture::{
    BundleSpec, DOC, LinkedDocument, ORG, SIGNED_AT, carried_key_bundle, content_key_bundle,
    document_projection, link_document,
};
use crate::sync::keys::content_key_signer_folder::{FIRST_KEY, Folder, twin};
use crate::sync::mutations::projection_verify::MAX_HISTORY_CHAIN_STEPS;
use crate::sync::mutations::verify_document_writer_projection;
use crate::sync::runner::executor_keys::build_attachment_access_material;
use crate::sync::verified_read::is_rollback_refusal;

const PRIVATE: &str = "ctr-private";
const SHARED: &str = "ctr-root";

/// A document of Alice in her private folder and in one that Bob could write to:
/// before she removed him, and after, when that folder has a new key.
struct Two {
    folder: Folder,
    alice: UserActor,
    private: Value,
    shared: Value,
    current: Value,
}

impl Two {
    fn new() -> Self {
        let mut folder = Folder::new();
        let alice = twin(&folder.alice);
        let private = make_root_plan(&mut TestRng(7), ORG, PRIVATE, &alice).writer_projection;
        let shared = folder.shared_with_bob("write");
        let current = folder.without_bob(&shared);
        Self {
            folder,
            alice,
            private,
            shared,
            current,
        }
    }

    /// The document, linked to the private folder and then to the other at `at`. It
    /// is the same one each time.
    fn document(&self, at: &Value) -> [LinkedDocument; 2] {
        let rng = &mut SplitMixRng(0xD0C);
        let first = link_document(rng, &self.private, &self.alice, &FIRST_KEY, None);
        let both = link_document(rng, at, &self.alice, &FIRST_KEY, Some(&first));
        [first, both]
    }

    /// The document as Alice made it while Bob had access, served with the shared
    /// folder at `state` in the `list`.
    fn serve(&self, state: &Value, list: List) -> Value {
        let [_, document] = self.document(&self.shared);
        let cited = [&self.private, &self.shared];
        let spec = BundleSpec {
            signer: &self.alice,
            epoch: 1,
            key: &FIRST_KEY,
            opening: &cited,
            targets: &cited,
        };
        let bundle = content_key_bundle(&mut SplitMixRng(3), &document, &spec);
        list.of(document_projection(
            &document,
            &[&self.private, state],
            &cited,
            &bundle,
        ))
    }

    /// The same, but she linked it only after the removal, which its history shows.
    fn serve_linked_later(&self, state: &Value, list: List) -> Value {
        let [first, document] = self.document(&self.current);
        let targets = [&self.private, &self.current];
        let spec = BundleSpec {
            signer: &self.alice,
            epoch: 1,
            key: &FIRST_KEY,
            opening: &[&self.private],
            targets: &targets,
        };
        let bundle = carried_key_bundle(&mut SplitMixRng(3), &first, &spec, &document);
        list.of(document_projection(
            &document,
            &[&self.private, state],
            &targets,
            &bundle,
        ))
    }

    /// Linked while Bob had access, but its current key bundle cites the folder after removal.
    fn serve_key_cited(&self, state: &Value, list: List) -> Value {
        let [_, document] = self.document(&self.shared);
        let targets = [&self.private, &self.current];
        let spec = BundleSpec {
            signer: &self.alice,
            epoch: 1,
            key: &FIRST_KEY,
            opening: &targets,
            targets: &targets,
        };
        let bundle = content_key_bundle(&mut SplitMixRng(3), &document, &spec);
        list.of(document_projection(
            &document,
            &[&self.private, state],
            &targets,
            &bundle,
        ))
    }

    /// The shared folder after Bob was added and removed `times` more.
    fn after_more_changes(&mut self, times: usize) -> Value {
        let mut state = self.current.clone();
        for _ in 0..times {
            let rng = &mut self.folder.rng;
            let bob = &self.folder.bob;
            let shared = share_container_at(rng, &state, &self.alice, bob, "write", SIGNED_AT).0;
            state = self.folder.without_bob(&shared);
        }
        state
    }
}

/// In which of the document's two lists the server names the shared folder.
#[derive(Clone, Copy, Debug)]
enum List {
    /// Folders that this user can open.
    Authorizing,
    /// Folders that only their public states are served of.
    Public,
}

const LISTS: [List; 2] = [List::Authorizing, List::Public];

impl List {
    fn of(self, projection: Value) -> Value {
        match self {
            Self::Authorizing => projection,
            Self::Public => as_public(projection, SHARED),
        }
    }
}

fn leaf(folder: &Value) -> &Value {
    folder["path"].as_array().unwrap().last().unwrap()
}

/// Adds `folder` to those that the caller cannot open. As the API does, it serves
/// the earlier states of the folder elsewhere.
fn add_public(projection: &mut Value, folder: &Value) {
    let level = folder["containerKeks"].as_array().unwrap().last().unwrap();
    let history = projection["documentContainerManifestHistory"].as_array_mut();
    let earlier = level["containerManifestHistory"].as_array().unwrap();
    history.unwrap().extend(earlier.iter().cloned());
    let public = projection["linkedContainerPublicPaths"].as_array_mut();
    public.unwrap().push(json!({
        "containerId": leaf(folder)["state"]["containerId"],
        "containerKeyEpoch": level["containerKeyEpoch"],
        "path": folder["path"],
    }));
}

/// The document for someone who cannot open the folder `id`.
fn as_public(mut projection: Value, id: &str) -> Value {
    let folders = projection["authorizingContainerPaths"].as_array_mut();
    let folders = folders.unwrap();
    let at = folders
        .iter()
        .position(|it| leaf(it)["state"]["containerId"] == id);
    let folder = folders.remove(at.unwrap());
    add_public(&mut projection, &folder);
    projection
}

/// How the device can know that the shared folder has changed.
#[derive(Clone, Copy, Debug)]
enum Known {
    /// It verified the document with the folder as it is now.
    Recorded,
    /// It is new, and its sync read the folder.
    Loaded,
    /// It is new, and the signed history of the document says so.
    Cited,
    /// It is new, and only the document's signed content-key bundle says so.
    CitedByKey,
}

/// What a device does that gives the folders of a document a key.
#[derive(Clone, Copy, Debug)]
enum Action {
    Edit,
    Link,
    Unlink,
    Attach,
}

fn act(action: Action, device: &mut Device, two: &Two, served: &Value) -> Pass {
    match action {
        Action::Edit => device.sync(served, &[]),
        Action::Link => {
            let other = make_root_plan(&mut TestRng(8), ORG, "ctr-other", &two.alice);
            device.relink(DocumentLinkSetOp::Link, &other.writer_projection, served)
        }
        Action::Unlink => device.relink(DocumentLinkSetOp::Unlink, &two.private, served),
        Action::Attach => device.attach(served),
    }
}

fn recorded_hash(device: &mut Device, kind: &str, id: &str) -> Option<String> {
    let found = get_access_manifest_checkpoint(&mut device.storage, kind, ORG, id);
    found.unwrap().map(|checkpoint| checkpoint.manifest_hash)
}

#[test]
fn no_key_is_made_for_a_folder_as_it_was_before_a_removal() {
    for known in [
        Known::Recorded,
        Known::Loaded,
        Known::Cited,
        Known::CitedByKey,
    ] {
        for list in LISTS {
            for action in [Action::Edit, Action::Link, Action::Unlink, Action::Attach] {
                let name = format!("{action:?} {list:?} {known:?}");
                let two = Two::new();
                let (older, current) = (&two.shared, &two.current);
                let mut device = Device::new(&two.alice, &[&two.alice]);
                let served = match known {
                    Known::Recorded => {
                        device.records(&two.serve(current, list));
                        two.serve(older, list)
                    }
                    Known::Loaded => {
                        device.loads(current);
                        two.serve(older, list)
                    }
                    Known::Cited => two.serve_linked_later(older, list),
                    Known::CitedByKey => two.serve_key_cited(older, list),
                };
                // Taken at its word, the answer has a key made for the one Bob has.
                let access = build_attachment_access_material(
                    crate::sync::executor::VerifiedDocumentHeadRef::from_verified(&served),
                    DOC,
                )
                .unwrap();
                let bobs = &leaf(older)["state"]["containerKeyEpochId"];
                let mut targets = access.wrap_targets.iter();
                assert!(targets.any(|it| *bobs == it.container_key_epoch_id));

                let pass = act(action, &mut device, &two, &served);
                let refusal = pass.result.expect_err(&name);
                assert!(is_rollback_refusal(&refusal), "{name}: {refusal}");
                assert_eq!(pass.pushed, Vec::<Value>::new(), "{name}");
                assert_eq!(device.incident_codes(), ["rollback"], "{name}");
                assert_eq!(device.queued(), 1, "{name}");
            }
        }
    }
}

/// The edit goes out, and the device has recorded the folder as it is now.
fn assert_sent(name: &str, device: &mut Device, pass: &Pass, folder: &Value) {
    assert!(pass.result.is_ok(), "{name}: {:?}", pass.result);
    assert_eq!(pass.pushed.len(), 1, "{name}");
    assert_eq!(device.incident_codes(), Vec::<String>::new(), "{name}");
    assert_eq!(device.queued(), 0, "{name}");
    let recorded = recorded_hash(device, "container", SHARED);
    assert_eq!(recorded.as_deref(), leaf(folder)["manifestHash"].as_str());
}

/// Nothing is wrong with a folder that the device has never seen, knows as it is,
/// or has not looked at for several changes.
#[test]
fn an_edit_is_sent_however_far_the_device_was_behind() {
    for list in LISTS {
        for (name, seen, more) in [
            ("new", None, 0),
            ("same", Some(false), 0),
            ("one change", Some(true), 0),
            ("five changes", Some(true), 2),
        ] {
            let mut two = Two::new();
            let now = two.after_more_changes(more);
            let mut device = Device::new(&two.alice, &[&two.alice]);
            if let Some(before_the_removal) = seen {
                let seen = if before_the_removal {
                    &two.shared
                } else {
                    &now
                };
                device.loads(seen);
            }
            let served = two.serve(&now, list);
            let pass = device.sync(&served, &[]);
            assert_sent(&format!("{list:?} {name}"), &mut device, &pass, &now);
        }
    }
}

/// Bob still has access, and knows nothing of Alice's folder but its public states.
#[test]
fn a_colleague_with_access_to_one_folder_edits_the_document() {
    let two = Two::new();
    let served = as_public(two.serve(&two.shared, List::Authorizing), PRIVATE);
    let mut device = Device::new(&two.folder.bob, &[&two.alice, &two.folder.bob]);
    seed_founder(&mut device.storage, ORG, "alice");
    let pass = device.sync(&served, &[]);
    assert_sent("Bob", &mut device, &pass, &two.shared);
    let private = recorded_hash(&mut device, "container", PRIVATE);
    assert_eq!(
        private.as_deref(),
        leaf(&two.private)["manifestHash"].as_str()
    );
}

/// The comparison may not give up on a history that is short enough to be verified,
/// because an honest folder would then count as a rollback.
#[test]
fn a_folder_is_followed_for_as_long_as_its_history_can_be_verified() {
    let state = |at: usize| {
        let previous = at.checked_sub(1).map(|it| it.to_string());
        let state = json!({ "epoch": at + 1, "previousManifestHash": previous });
        json!({ "manifestHash": at.to_string(), "state": state })
    };
    let states: Vec<Value> = (0..MAX_HISTORY_CHAIN_STEPS).map(state).collect();
    let named = states.iter().enumerate();
    let by_hash = StringMap::from_pairs(named.map(|(at, it)| (at.to_string(), it)));
    let (first, last) = (&states[0], states.last().unwrap());
    let entries = CitedContainerEntriesRef::from_verified(&by_hash);
    assert!(descends_from(
        entries,
        CitedContainerEntryRef::from_verified(last),
        CitedContainerEntryRef::from_verified(first),
    ));
    assert!(!descends_from(
        entries,
        CitedContainerEntryRef::from_verified(first),
        CitedContainerEntryRef::from_verified(last),
    ));
}

/// Another operation read the folder while the answer was on its way.
#[test]
fn an_overtaken_answer_is_read_again_once() {
    for list in LISTS {
        for honest in [true, false] {
            let two = Two::new();
            let older = two.serve(&two.shared, list);
            let newer = two.serve(&two.current, list);
            let mut device = Device::new(&two.alice, &[&two.alice]);
            let mut reads = 0;
            let pass = device.sync_with(&[], |device| {
                reads += 1;
                if reads == 1 {
                    device.records(&newer);
                }
                let up_to_date = honest && reads > 1;
                let answer = if up_to_date { &newer } else { &older };
                answer.clone()
            });
            let name = format!("{list:?} honest={honest}");
            assert_eq!(reads, 2, "{name}");
            if honest {
                assert_sent(&name, &mut device, &pass, &two.current);
            } else {
                assert!(is_rollback_refusal(&pass.result.unwrap_err()), "{name}");
                assert_eq!(device.incident_codes(), ["rollback"], "{name}");
                assert_eq!(device.queued(), 1, "{name}");
            }
        }
    }
}

/// The copy that the device keeps of a document names the keys of both folders.
#[test]
fn a_kept_document_is_read_again_once_a_folder_has_changed() {
    for list in LISTS {
        let two = Two::new();
        let kept = two.serve(&two.shared, list);
        let mut device = Device::new(&two.alice, &[&two.alice]);
        device.records(&kept);
        device
            .exec
            .prime_verified_doc_projection(DOC.to_owned(), kept);
        let is_kept = |device: &mut Device| {
            let found = device
                .exec
                .cached_document_projection(&mut device.storage, DOC);
            found.unwrap().is_some()
        };
        assert!(is_kept(&mut device), "{list:?}");
        device.loads(&two.current);
        assert!(!is_kept(&mut device), "{list:?}");
    }
}

fn assert_refused_unrecorded(name: &str, two: &Two, served: &Value) {
    let mut device = Device::new(&two.alice, &[&two.alice]);
    let pass = device.sync(served, &[]);
    assert!(pass.result.is_err(), "{name}");
    assert_eq!(pass.pushed, Vec::<Value>::new(), "{name}");
    for (kind, id) in [
        ("document", DOC),
        ("container", PRIVATE),
        ("container", SHARED),
        ("container", "ctr-other"),
    ] {
        assert_eq!(recorded_hash(&mut device, kind, id), None, "{name}: {id}");
    }
}

/// Whichever of the two states came last would count as the folder's present one.
#[test]
fn a_folder_in_both_lists_is_refused() {
    let two = Two::new();
    let (older, newer) = (&two.shared, &two.current);
    for (name, authorizing, public) in [
        ("older, then newer", older, newer),
        ("newer, then older", newer, older),
    ] {
        let mut served = two.serve(authorizing, List::Authorizing);
        add_public(&mut served, public);
        assert_refused_unrecorded(name, &two, &served);
    }
}

/// The folder is genuine, but the document is not in it. The server could have its
/// state recorded that way.
#[test]
fn a_folder_that_the_document_is_not_in_is_refused() {
    for list in LISTS {
        let two = Two::new();
        let other = make_root_plan(&mut TestRng(8), ORG, "ctr-other", &two.alice);
        let mut added = other.writer_projection;
        let _ = added.as_object_mut().unwrap().remove("containerId");
        let mut served = two.serve(&two.current, list);
        match list {
            List::Public => add_public(&mut served, &added),
            List::Authorizing => {
                let folders = served["authorizingContainerPaths"].as_array_mut();
                folders.unwrap().push(added);
            }
        }
        assert_refused_unrecorded(&format!("{list:?}"), &two, &served);
    }
}

/// The device keeps the document as its own change left it. That copy has to pass
/// the checks of an answer, also if Alice was given access to the folder only after
/// it was served.
#[test]
fn a_changed_document_is_kept_with_the_folders_it_is_in() {
    const OTHER: &str = "ctr-other";
    for list in LISTS {
        let two = Two::new();
        let mut served = two.serve(&two.current, list);
        if matches!(list, List::Authorizing) {
            let _ = served["authorizingContainerPaths"][1]
                .as_object_mut()
                .unwrap()
                .remove("containerId");
        }
        let other = make_root_plan(&mut TestRng(8), ORG, OTHER, &two.alice).writer_projection;
        let link = (DocumentLinkSetOp::Link, &other);
        let unlink = (DocumentLinkSetOp::Unlink, &two.current);
        for (name, changes, left) in [
            ("link", &[link][..], &[OTHER, PRIVATE, SHARED][..]),
            ("unlink", &[unlink][..], &[PRIVATE][..]),
            ("move", &[link, unlink][..], &[OTHER, PRIVATE][..]),
        ] {
            let name = format!("{list:?} {name}");
            let mut device = Device::new(&two.alice, &[&two.alice]);
            for (op, folder) in changes {
                let pass = device.relink(*op, folder, &served);
                assert!(pass.result.is_ok(), "{name}: {:?}", pass.result);
                assert_eq!(pass.pushed.len(), 1, "{name}");
            }
            let kept = device
                .exec
                .cached_document_projection(&mut device.storage, DOC);
            let kept = kept.unwrap().expect(&name);
            let mut ids: Vec<_> = linked_folder_paths(&kept)
                .map(|folder| leaf(folder)["state"]["containerId"].as_str().unwrap())
                .collect();
            ids.sort_unstable();
            assert_eq!(ids, left, "{name}");
            let linked = &kept["documentManifest"]["state"]["linkedContainerIds"];
            assert_eq!(linked, &json!(left), "{name}");
            let signers = device.exec.signer_public_keys();
            let verified = verify_document_writer_projection(
                crate::sync::mutations::projection_verify::DocumentProjectionWire::from_wire(&kept),
                signers,
                &StringMap::new(),
            );
            assert!(verified.is_ok(), "{name}: {verified:?}");
            device.records(&kept);
            assert_eq!(device.incident_codes(), Vec::<String>::new(), "{name}");
        }
    }
}
