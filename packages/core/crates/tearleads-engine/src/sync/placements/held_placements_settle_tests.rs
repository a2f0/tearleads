//! What a verified head decides, and what an own change of the folders stores.
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use std::cell::Cell;

use serde_json::{Value, json};
use tearleads_client::ports::{SqlQuery, SqlValue, StoragePort};
use tearleads_client::repos::checkpoints::list_access_manifest_checkpoints_of_object;
use tearleads_client::repos::documents::{
    delete_document_local_records, replace_document_container_links,
    update_document_projection_container,
};
use tearleads_client::repos::incidents::list_security_incidents;
use tearleads_client::repos::restored_checkpoints::{
    RestoredCheckpoint, list_restored_checkpoints, replace_restored_checkpoints,
};
use tearleads_core::canonical::{StringMap, StringSet};

use super::evidence::PlacementEvidence::{Claimed, Disputed, Hidden};
use super::fixtures::{Device, HOME, NONE, Note, OTHER, after, heads_of, list_into, shown};
use super::{VerifiedDocumentHeadRef, store_own_link_set};

use crate::editing::{RelinkDocumentInput, relink_document};
use crate::sync::SyncError;
use crate::sync::document_link_set::DocumentLinkSetOp::{Link, Unlink};
use crate::sync::documents::document_link_set_helpers::persist_link_set_local_ack;
use crate::sync::manifest_epoch::ManifestEpoch;
use crate::sync::proj::projections_citations::HeldProjectionCitations;
use crate::sync::purge_placement::{DocumentPurgeOutcome, ExpectedPurgePlacement};
use crate::sync::root_founders::Founders;
use crate::sync::tests::sync_container_test_helpers::{
    DynamicMockHttp, SplitMixRng, authed_mock_client, signer_keys_for,
};
use crate::sync::trust::parse::trust_projection_parse::DocumentProjectionWire;
use crate::sync::vouched_users::accept_signed_document;
use crate::test_support::FixedClock;

/// The server has accepted that this device changed the note to `head`.
fn store_own(device: &mut Device, note: &Note, head: &Value) -> Result<(), SyncError> {
    let state = &head["documentManifest"]["state"];
    let linked: Vec<String> = serde_json::from_value(state["linkedContainerIds"].clone()).unwrap();
    let db = &mut device.world.db;
    let head = VerifiedDocumentHeadRef::from_verified(head);
    store_own_link_set(db, "documents", &note.id, &linked, head, &after(0))
}

/// This device starts a change from `head`, which it already had.
fn accept_held(device: &mut Device, head: &Value) -> Result<(), SyncError> {
    let world = &mut device.world;
    let signers = signer_keys_for(&[&world.alice]);
    let founders = Founders::known_to(&world.alice.author, false);
    let (db, groups, now) = (&mut world.db, StringMap::new(), after(0));
    accept_signed_document(
        db,
        &founders,
        DocumentProjectionWire::from_wire(head),
        &signers,
        &groups,
        &now,
    )
}

fn verified(device: &mut Device, note: &Note) -> Vec<String> {
    let db = &mut device.world.db;
    list_access_manifest_checkpoints_of_object(db, "document", &note.id)
        .unwrap()
        .into_iter()
        .map(|head| head.manifest_hash)
        .collect()
}

/// A restored file names a later head of the note than the one that this device already
/// had. The server can have that later one.
#[test]
fn a_head_that_this_device_had_is_not_behind_a_file() {
    for is_own_change in [true, false] {
        let mut device = Device::new();
        let note = device.unread_note("doc-1");
        let in_file = RestoredCheckpoint {
            object_kind: "document".to_owned(),
            object_id: note.id.clone(),
            organization_id: "org-1".to_owned(),
            position: 9,
            hash: "ab".repeat(32),
        };
        replace_restored_checkpoints(&mut device.world.db, &[in_file]).unwrap();
        let taken = if is_own_change {
            store_own(&mut device, &note, note.head())
        } else {
            accept_held(&mut device, note.head())
        };
        taken.unwrap();
        assert_eq!(verified(&mut device, &note), [Note::hash_of(note.head())]);
        let db = &mut device.world.db;
        assert_eq!(list_security_incidents(db, 10).unwrap(), []);
        let open = list_restored_checkpoints(db, "document", &note.id).unwrap();
        assert_eq!(open.len(), 1, "{is_own_change}");
    }
}

/// The user deletes the note, or moves it, while its head is on the way to the lane. That
/// head decides nothing then, and is not one to go on with.
#[test]
fn a_head_that_decides_nothing_is_not_reported_as_settled() {
    let waits = [(HOME.to_owned(), Hidden { attempts: 0 })];
    for (is_deleted, expected) in [(true, &[][..]), (false, &waits)] {
        let mut device = Device::new();
        let note = device.note("doc-1");
        let _ = device.list(HOME, &[], &[note.tombstone(HOME, 0)]);
        let steps = Cell::new(0);
        let run = device.run_beside(&StringSet::new(), 0, heads_of(&[&note]), |db, _| {
            steps.set(steps.get() + 1);
            if steps.get() == 2 && is_deleted {
                assert!(delete_document_local_records(db, "documents", &note.local_id).unwrap());
            } else if steps.get() == 2 {
                let input = RelinkDocumentInput {
                    local_id: Some(&note.local_id),
                    document_id: Some(&note.id),
                    target_container_id: Some(OTHER),
                    source_container_id: None,
                    add_container_ids: &[],
                    remove_container_ids: &[],
                    replace_linked_containers: false,
                    now_iso: &after(0),
                };
                let _ = relink_document(db, &mut SplitMixRng(3), &input).unwrap();
            }
        });
        assert_eq!(run.asked(), [["doc-1"]]);
        assert_eq!(run.outcome().settled_document_ids, NONE);
        let kept = device.lane.cached_verified_doc_projection(&note.id);
        assert!(kept.is_none(), "{is_deleted}");
        assert_eq!(device.evidence(&note), expected);
    }
}

#[test]
fn listing_an_own_link_and_an_own_unlink_asks_for_nothing() {
    let mut device = Device::new();
    let mut note = device.note("doc-1");
    for (op, folder, expected) in [(Link, OTHER, &[OTHER, HOME][..]), (Unlink, HOME, &[OTHER])] {
        device.relinks(&mut note, op, folder);
        assert_eq!(device.links(&note), expected, "{op:?}");
        let head = Note::hash_of(note.head());
        assert_eq!(verified(&mut device, &note), [head], "{op:?}");
        let listed = device.list(OTHER, &[note.row(note.head())], &[]);
        assert_eq!(listed.discovered_document_ids, NONE, "{op:?}");
        assert!(!device.owes_read(&note), "{op:?}");
    }
}

/// Such a change is stored by a version that leaves the checkpoint behind. The note
/// then owes one read, and none after it.
#[test]
fn an_own_link_without_its_checkpoint_costs_one_read() {
    let mut device = Device::new();
    let mut note = device.note("doc-1");
    device.relinked(&mut note, Link, OTHER);
    let (head, linked) = (note.head().clone(), [HOME, OTHER].map(str::to_owned));
    let epoch = ManifestEpoch::of_projection(&head).unwrap();
    let (db, hash) = (&mut device.world.db, Note::hash_of(&head));
    persist_link_set_local_ack(db, "documents", &note.id, &linked, hash, epoch, &after(0)).unwrap();
    for expected in [&["doc-1"][..], &[]] {
        let listed = device.list(OTHER, &[note.row(&head)], &[]);
        assert_eq!(listed.discovered_document_ids, expected);
        device.read(&note, &head);
    }
    assert_eq!(device.shown(&note), shown(&[OTHER, HOME], Some(HOME)));
}

#[test]
fn an_older_head_cannot_take_an_own_link_back() {
    let mut device = Device::new();
    let mut note = device.note("doc-1");
    device.relinks(&mut note, Link, OTHER);
    // A read that began before the change comes back with the head from then.
    device.settle(&note, &note.heads[0]);
    assert_eq!(device.shown(&note), shown(&[OTHER, HOME], Some(HOME)));
    let row = device.record(&note);
    let head = Note::hash_of(note.head());
    assert_eq!(row.access_state_hash.as_deref(), Some(head));
}

/// Somebody can change the note again before the answer to the own change is here.
#[test]
fn an_own_change_does_not_take_a_newer_head_back() {
    let mut device = Device::new();
    let mut note = device.note("doc-1");
    device.relinked(&mut note, Link, OTHER);
    device.relinked(&mut note, Unlink, HOME);
    device.read(&note, note.head());
    store_own(&mut device, &note, &note.heads[1]).unwrap();
    assert_eq!(device.shown(&note), shown(&[OTHER], Some(OTHER)));
    let head = Note::hash_of(note.head());
    assert_eq!(verified(&mut device, &note), [head]);
}

#[test]
fn an_own_change_that_does_not_follow_the_verified_head_stores_nothing() {
    let mut device = Device::new();
    let mut note = device.note("doc-1");
    device.relinked(&mut note, Link, OTHER);
    let mut torn = note.head().clone();
    torn["documentManifestHistory"] = json!([]);
    torn["documentManifest"]["state"]["previousManifestHash"] = json!("0".repeat(64));
    let before = verified(&mut device, &note);
    assert!(store_own(&mut device, &note, &torn).is_err());
    assert_eq!(device.links(&note), [HOME]);
    assert_eq!(verified(&mut device, &note), before);
}

/// The accepted change is newer than any tombstone about the note.
#[test]
fn an_own_change_ends_what_a_tombstone_hid() {
    let mut device = Device::new();
    let mut note = device.note("doc-1");
    let _ = device.list(HOME, &[], &[note.tombstone(HOME, 1)]);
    assert_eq!(device.shown(&note), shown(&[], None));
    device.relinks(&mut note, Link, OTHER);
    assert_eq!(device.evidence(&note), []);
    assert_eq!(device.shown(&note), shown(&[OTHER, HOME], Some(OTHER)));
}

/// The change can be the first part of a move. The rest of it is still to be sent.
#[test]
fn a_part_of_an_own_move_leaves_the_note_where_the_user_put_it() {
    let mut device = Device::new();
    let mut note = device.note("doc-1");
    let _ = device.list(HOME, &[], &[note.tombstone(HOME, 1)]);
    let (db, goal) = (&mut device.world.db, Some("ctr-goal"));
    update_document_projection_container(db, &note.local_id, goal, &after(0)).unwrap();
    device.relinks(&mut note, Link, OTHER);
    assert_eq!(device.shown(&note), shown(&[OTHER, HOME], goal));
}

/// Every edit of the note reads its head. The reads that a doubtful removal may
/// still cost are not used up by that.
#[test]
fn a_read_for_another_reason_uses_up_no_read_of_a_note_that_is_shown() {
    let mut device = Device::new();
    let note = device.note("doc-1");
    let _ = device.list(HOME, &[], &[note.tombstone(HOME, 1)]);
    for _ in 0..3 {
        device.settle(&note, note.head());
        assert_eq!(
            device.evidence(&note),
            [(HOME.to_owned(), Disputed { attempts: 1 })]
        );
    }
    assert_eq!(device.shown(&note), shown(&[HOME], Some(HOME)));
}

/// The level is the highest one among the folders of the head.
#[test]
fn a_head_decides_what_the_user_may_do() {
    let mut device = Device::new();
    device.set_level(HOME, "read");
    device.set_level(OTHER, "write");
    let mut note = device.note("doc-1");
    for (op, level) in [(Link, "write"), (Unlink, "read")] {
        device.relinked(&mut note, op, OTHER);
        device.read(&note, note.head());
        assert_eq!(device.record(&note).effective_access_level, level);
    }
}

/// A session keeps heads in memory. A listing that names a newer one ends their use.
#[test]
fn a_head_in_memory_is_not_used_once_a_newer_one_is_listed() {
    let mut device = Device::new();
    let mut note = device.note("doc-1");
    let known = note.head().clone();
    device
        .lane
        .prime_verified_doc_projection(note.id.clone(), known.clone());
    let in_memory = |device: &mut Device| {
        let db = &mut device.world.db;
        device.lane.forget_stale_document_head(db, "doc-1");
        device.lane.cached_verified_doc_projection("doc-1").cloned()
    };
    assert_eq!(in_memory(&mut device), Some(known));
    device.relinked(&mut note, Link, OTHER);
    let _ = device.list(HOME, &[note.row(note.head())], &[]);
    assert_eq!(in_memory(&mut device), None);
}

/// The user deletes a note in Recovery for good, and its head still names the folder
/// that hides it. The deletion is off, and the user finds the note there again.
#[test]
fn a_note_that_is_not_purged_is_shown_where_its_head_names_it() {
    for kind in ["documents", "journal"] {
        let mut device = Device::new();
        let note = device.note("doc-1");
        let _ = device.list(HOME, &[], &[note.tombstone(HOME, 1)]);
        assert_eq!(device.shown(&note), shown(&[], None));
        let (db, clock) = (&mut device.world.db, FixedClock(2_000));
        let of_kind = SqlQuery {
            sql: "UPDATE documents SET app_kind = ?1".to_owned(),
            bindings: vec![SqlValue::Text(kind.to_owned())],
        };
        assert_eq!(db.exec(&of_kind).unwrap().rows_affected, 1);
        let selected = ExpectedPurgePlacement::document(db, &note.local_id, &note.id).unwrap();
        let mut http = DynamicMockHttp::new(heads_of(&[&note]));
        let now = after(2);
        let outcome = device.lane.purge_document(
            db,
            &mut authed_mock_client(&mut http, &clock),
            &mut SplitMixRng(3),
            &mut HeldProjectionCitations::default(),
            crate::sync::coordinator::DocumentSyncTarget::new(kind, &note.local_id, &note.id, &now),
            &selected,
        );
        assert!(matches!(outcome.unwrap(), DocumentPurgeOutcome::Kept));
        assert_eq!(http.requests.len(), 1, "only the head");
        assert_eq!(device.shown(&note), shown(&[HOME], Some(HOME)), "{kind}");
        assert_eq!(
            device.evidence(&note),
            [(HOME.to_owned(), Disputed { attempts: 1 })]
        );
        // What the user selects now is what the head says.
        let db = &mut device.world.db;
        let selected = ExpectedPurgePlacement::document(db, &note.local_id, &note.id).unwrap();
        let links = selected.split_links(
            &crate::sync::deletions::purge_parse::parse_doc_placement_view(note.head()).unwrap(),
        );
        assert_eq!(
            (links.inside, links.outside),
            (vec![HOME.to_owned()], Vec::new())
        );
    }
}

/// Another device takes the note out of the folder while this one adds it to another.
#[test]
fn an_own_change_does_not_answer_a_tombstone_that_came_after_its_start() {
    let mut device = Device::new();
    let mut note = device.note("doc-1");
    let tomb = [note.tombstone(HOME, 1)];
    let _ = list_into(&mut device.world.db, HOME, &[], &tomb, 1);
    device.relinks(&mut note, Link, OTHER);
    let hidden = Hidden { attempts: 0 };
    assert_eq!(device.evidence(&note), [(HOME.to_owned(), hidden)]);
    assert_eq!(device.shown(&note).folders, [OTHER]);
}

/// Lists the note in [`OTHER`], `minutes` after it was stored, at the head that this
/// device knows and that does not name the folder.
fn claim(device: &mut Device, note: &Note, minutes: u32) {
    let mut row = note.row(&note.heads[0]);
    row.linked_container_ids = vec![HOME.to_owned(), OTHER.to_owned()];
    let _ = list_into(&mut device.world.db, OTHER, &[row], &[], minutes);
    let claimed = Claimed { attempts: 0 };
    assert_eq!(device.evidence(note), [(OTHER.to_owned(), claimed)]);
}

/// The other folder lists the note already, while the answer to the change is on its way.
#[test]
fn an_own_change_answers_a_claim_that_came_after_its_start() {
    let mut device = Device::new();
    let mut note = device.note("doc-1");
    claim(&mut device, &note, 1);
    device.relinks(&mut note, Link, OTHER);
    assert_eq!(device.shown(&note), shown(&[OTHER, HOME], Some(HOME)));
    assert_eq!(device.evidence(&note), []);
}

/// A claim is about a folder without a link, so it says nothing against one.
#[test]
fn a_claim_that_is_left_over_hides_no_link() {
    let mut device = Device::new();
    let mut note = device.note("doc-1");
    claim(&mut device, &note, 0);
    device.relinked(&mut note, Link, OTHER);
    let (head, linked) = (note.head().clone(), [HOME, OTHER].map(str::to_owned));
    let epoch = ManifestEpoch::of_projection(&head).unwrap();
    let (db, hash) = (&mut device.world.db, Note::hash_of(&head));
    persist_link_set_local_ack(db, "documents", &note.id, &linked, hash, epoch, &after(0)).unwrap();
    assert_eq!(device.shown(&note), shown(&[OTHER, HOME], Some(HOME)));
}

/// A listing can have something about two folders of a note. One head is enough.
#[test]
fn one_head_decides_about_two_folders() {
    for is_claim in [false, true] {
        let mut device = Device::new();
        let mut note = device.note_in_both("doc-1");
        let _ = device.list(HOME, &[], &[note.tombstone(HOME, 0)]);
        let second = if is_claim {
            // The device had lost the other folder, and with it the link.
            let db = &mut device.world.db;
            replace_document_container_links(db, &note.id, &[HOME], &after(0)).unwrap();
            let _ = device.list(OTHER, &[note.row(note.head())], &[]);
            Claimed { attempts: 0 }
        } else {
            let _ = device.list(OTHER, &[], &[note.tombstone(OTHER, 0)]);
            Hidden { attempts: 0 }
        };
        let hidden = Hidden { attempts: 0 };
        let both = [(OTHER.to_owned(), second), (HOME.to_owned(), hidden)];
        assert_eq!(device.evidence(&note), both, "{is_claim}");
        device.relinked(&mut note, Unlink, HOME);
        let run = device.run(0, heads_of(&[&note]));
        assert_eq!(run.asked(), [["doc-1"]], "{is_claim}");
        let place = shown(&[OTHER], Some(OTHER));
        assert_eq!(device.shown(&note), place, "{is_claim}");
        let left =
            Vec::from_iter((!is_claim).then(|| (OTHER.to_owned(), Disputed { attempts: 1 })));
        assert_eq!(device.evidence(&note), left, "{is_claim}");
    }
}
