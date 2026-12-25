//! Compares [`carry_edits`] with Loro's own [`LoroDoc::apply_diff`], which stays the measure of
//! what it has to do.

#![allow(clippy::unwrap_used, clippy::disallowed_methods)]

use loro::event::DiffBatch;
use loro::{
    Container, ContainerTrait as _, LoroDoc, LoroList, LoroMap, LoroText, ValueOrContainer,
};

use super::carry_edits;
use crate::crdt::{
    create_document_with_peer_id, export_full_history_snapshot, import_snapshot, import_updates,
};

/// Numbers that look random and are the same in every run.
struct Dice(u64);

impl Dice {
    fn below(&mut self, end: usize) -> usize {
        self.0 ^= self.0 << 13;
        self.0 ^= self.0 >> 7;
        self.0 ^= self.0 << 17;
        usize::try_from(self.0 % u64::try_from(end.max(1)).unwrap()).unwrap()
    }

    fn word(&mut self) -> &'static str {
        ["a", "note ", "Größe", "🌲🌳", "\n", "1.5"][self.below(6)]
    }

    fn key(&mut self) -> String {
        format!("k{}", self.below(4))
    }
}

fn map_at(list: &LoroList, index: usize) -> Option<LoroMap> {
    match list.get(index)? {
        ValueOrContainer::Container(Container::Map(map)) => Some(map),
        _ => None,
    }
}

fn edit_text(text: &LoroText, dice: &mut Dice) {
    let len = text.len_unicode();
    if dice.below(3) == 0 && len > 0 {
        let at = dice.below(len);
        text.delete(at, 1 + dice.below((len - at).min(4))).unwrap();
    } else {
        text.insert(dice.below(len + 1), dice.word()).unwrap();
    }
}

fn edit_map(map: &LoroMap, dice: &mut Dice) {
    let key = dice.key();
    match dice.below(4) {
        0 => map.delete(&key).unwrap(),
        1 => map.insert(&key, 0.5).unwrap(),
        2 => map.insert(&key, dice.below(2) == 0).unwrap(),
        _ => map.insert(&key, dice.word()).unwrap(),
    }
}

/// A row with a map in it, as documents have them, and also a list and a text.
fn add_row(rows: &LoroList, dice: &mut Dice) {
    let at = dice.below(rows.len() + 1);
    let row = rows.insert_container(at, LoroMap::new()).unwrap();
    row.insert("id", dice.word()).unwrap();
    edit_map(
        &row.insert_container("fields", LoroMap::new()).unwrap(),
        dice,
    );
    let list = row.insert_container("list", LoroList::new()).unwrap();
    list.insert(0, dice.word()).unwrap();
    edit_text(&list.insert_container(1, LoroText::new()).unwrap(), dice);
}

fn edit_row(rows: &LoroList, dice: &mut Dice) {
    let Some(row) = map_at(rows, dice.below(rows.len())) else {
        return add_row(rows, dice);
    };
    let key = ["fields", "list", "id"][dice.below(3)];
    match row.get(key) {
        Some(ValueOrContainer::Container(Container::Map(fields))) => edit_map(&fields, dice),
        Some(ValueOrContainer::Container(Container::List(list))) => {
            for index in 0..list.len() {
                if let Some(ValueOrContainer::Container(Container::Text(text))) = list.get(index) {
                    edit_text(&text, dice);
                }
            }
            let word = dice.word();
            list.insert(dice.below(list.len() + 1), word).unwrap();
        }
        _ => row.insert("id", dice.word()).unwrap(),
    }
}

fn edit(doc: &LoroDoc, dice: &mut Dice) {
    let rows = doc.get_list("rows");
    let content = doc.get_map("content");
    match dice.below(9) {
        0..=2 => edit_text(&doc.get_text("text"), dice),
        3 => edit_map(&doc.get_map("fields"), dice),
        4 => add_row(&rows, dice),
        5 if !rows.is_empty() => rows.delete(dice.below(rows.len()), 1).unwrap(),
        5 | 6 => edit_row(&rows, dice),
        // A new map in the place of the last one of that name.
        7 => {
            let slot = content.insert_container(&dice.key(), LoroMap::new());
            edit_map(&slot.unwrap(), dice);
        }
        _ => content.delete(&dice.key()).unwrap(),
    }
    if dice.below(6) == 0 {
        doc.commit();
    }
}

fn copy(doc: &LoroDoc, peer: u64) -> LoroDoc {
    let new = create_document_with_peer_id(peer).unwrap();
    import_snapshot(&new, &export_full_history_snapshot(doc).unwrap()).unwrap();
    new
}

/// Makes a document, a copy that both sides know, and what `count` edits changed in it.
fn edited(dice: &mut Dice, count: usize) -> (LoroDoc, LoroDoc, DiffBatch) {
    let base = create_document_with_peer_id(1).unwrap();
    for _ in 0..12 {
        edit(&base, dice);
    }
    base.commit();
    let live = copy(&base, 2);
    let from = live.oplog_frontiers();
    for _ in 0..count {
        edit(&live, dice);
    }
    live.commit();
    let edits = live.diff(&from, &live.oplog_frontiers()).unwrap();
    (base, live, edits)
}

#[test]
fn a_copy_gets_the_same_content_as_from_loro() {
    for seed in 1..400 {
        let mut dice = Dice(seed * 0x9E37_79B9);
        let count = 1 + dice.below(25);
        let (base, live, edits) = edited(&mut dice, count);
        let (ours, theirs) = (copy(&base, 3), copy(&base, 3));
        theirs.apply_diff(edits.clone()).unwrap();
        carry_edits(&ours, &edits).unwrap();
        ours.commit();
        assert_eq!(ours.get_deep_value(), live.get_deep_value(), "seed {seed}");
        assert_eq!(
            ours.get_deep_value(),
            theirs.get_deep_value(),
            "seed {seed}"
        );

        // The edits arrive on another device as they are here.
        let other = copy(&base, 4);
        let sent = ours.export(loro::ExportMode::all_updates()).unwrap();
        import_updates(&other, &[sent]).unwrap();
        assert_eq!(other.get_deep_value(), live.get_deep_value(), "seed {seed}");
    }
}

/// Somebody else has changed the target meanwhile, and maybe deleted what the edits are in.
#[test]
fn a_target_that_moved_on_ends_as_with_loro() {
    let (mut carried, mut refused) = (0, 0);
    for seed in 1..400 {
        let mut dice = Dice(seed * 0x51_7CC1);
        let (base, _, edits) = edited(&mut dice, 8);
        let moved = copy(&base, 5);
        for _ in 0..8 {
            edit(&moved, &mut dice);
        }
        moved.commit();
        let (ours, theirs) = (copy(&moved, 3), copy(&moved, 3));
        let expected = theirs.apply_diff(edits.clone());
        let got = carry_edits(&ours, &edits);
        assert_eq!(got.is_ok(), expected.is_ok(), "seed {seed}: {got:?}");
        if got.is_ok() {
            assert_eq!(
                ours.get_deep_value(),
                theirs.get_deep_value(),
                "seed {seed}"
            );
            carried += 1;
        } else {
            refused += 1;
        }
    }
    assert!(carried > 50 && refused > 5, "{carried} {refused}");
}

#[test]
fn formatted_text_keeps_its_format() {
    let base = create_document_with_peer_id(1).unwrap();
    base.get_text("text").insert(0, "one two three").unwrap();
    base.commit();
    let live = copy(&base, 2);
    let from = live.oplog_frontiers();
    live.get_text("text").mark(4..7, "bold", true).unwrap();
    live.get_text("text").insert(6, "🌲").unwrap();
    live.commit();
    let edits = live.diff(&from, &live.oplog_frontiers()).unwrap();
    let ours = copy(&base, 3);
    carry_edits(&ours, &edits).unwrap();
    assert_eq!(
        ours.get_text("text").to_delta(),
        live.get_text("text").to_delta()
    );
}

#[test]
fn a_container_that_the_target_does_not_have_is_refused() {
    let base = create_document_with_peer_id(1).unwrap();
    let mut dice = Dice(7);
    add_row(&base.get_list("rows"), &mut dice);
    base.commit();
    let live = copy(&base, 2);
    let from = live.oplog_frontiers();
    let row = map_at(&live.get_list("rows"), 0).unwrap();
    assert!(!row.is_deleted());
    row.insert("id", "changed").unwrap();
    live.commit();
    let edits = live.diff(&from, &live.oplog_frontiers()).unwrap();
    let stranger = create_document_with_peer_id(3).unwrap();
    assert!(stranger.apply_diff(edits.clone()).is_err());
    let refusal = carry_edits(&stranger, &edits).unwrap_err().to_string();
    assert!(refusal.contains("no container"), "{refusal}");
}

#[test]
fn kinds_that_documents_do_not_hold_are_refused() {
    type Edit = fn(&LoroDoc);
    let edits: [(Edit, &str); 3] = [
        (
            |doc| {
                let _ = doc.get_tree("tree").create(None).unwrap();
            },
            "do not hold",
        ),
        // Loro reports these as edits of a list, and the target has no list by that ID.
        (
            |doc| doc.get_movable_list("movable").insert(0, 1).unwrap(),
            "no container",
        ),
        (
            |doc| {
                let list = loro::LoroMovableList::new();
                drop(doc.get_map("map").insert_container("list", list).unwrap());
            },
            "do not hold",
        ),
    ];
    for (edit, reason) in edits {
        let live = create_document_with_peer_id(2).unwrap();
        let from = live.oplog_frontiers();
        edit(&live);
        live.commit();
        let edits = live.diff(&from, &live.oplog_frontiers()).unwrap();
        let target = create_document_with_peer_id(3).unwrap();
        let refusal = carry_edits(&target, &edits).unwrap_err().to_string();
        assert!(refusal.contains(reason), "{refusal}");
    }
}
