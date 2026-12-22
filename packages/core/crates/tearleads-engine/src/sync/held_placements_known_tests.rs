//! Which holds a query takes down, and that it reads no others.
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use super::super::fixtures::{Device, HOME, NONE, OTHER, after, list_into};
use super::list_holds_known_to;
use crate::sync::step_projection::ProjectionTarget;

#[test]
fn a_query_takes_down_only_the_holds_on_what_it_asks_for() {
    let mut device = Device::new();
    let notes = ["doc-1", "doc-2", "doc-3"].map(|name| device.note(name));
    let gone = notes.each_ref().map(|note| note.tombstone(HOME, 0));
    let _ = device.list(HOME, &[], &gone);
    let mut known = |query: ProjectionTarget| {
        let holds = list_holds_known_to(&mut device.world.db, &query, &after(0)).unwrap();
        Vec::from_iter(holds.into_iter().map(|hold| hold.document_id))
    };
    let id = |name: &str| name.to_owned();
    assert_eq!(known(ProjectionTarget::Document(id("doc-2"))), ["doc-2"]);
    let batch = ProjectionTarget::DocumentBatch {
        primary_id: id("doc-3"),
        extra_ids: vec![id("doc-1")],
    };
    assert_eq!(known(batch), ["doc-3", "doc-1"]);
    let named = ProjectionTarget::ContainerMetadata {
        container_id: id(HOME),
        document_id: id("doc-1"),
        extra_containers: Vec::new(),
    };
    for folder in [ProjectionTarget::Container(id("doc-1")), named] {
        assert_eq!(known(folder), NONE);
    }
}

/// A listing goes on while a replayed query keeps the time of its start.
#[test]
fn a_query_knows_every_claim_but_no_tombstone_from_after_its_start() {
    let mut device = Device::new();
    let note = device.note("doc-1");
    let mut row = note.row(note.head());
    row.linked_container_ids = vec![HOME.to_owned(), OTHER.to_owned()];
    let db = &mut device.world.db;
    let _ = list_into(db, OTHER, &[row], &[], 1);
    let _ = list_into(db, HOME, &[], &[note.tombstone(HOME, 1)], 1);
    for (minutes, expected) in [(0, &[OTHER][..]), (1, &[HOME, OTHER])] {
        let query = ProjectionTarget::Document(note.id.clone());
        let holds = list_holds_known_to(db, &query, &after(minutes)).unwrap();
        let mut folders = Vec::from_iter(holds.into_iter().map(|hold| hold.container_id));
        folders.sort_unstable_by_key(|folder| folder != HOME);
        assert_eq!(folders, expected, "{minutes}");
    }
}
