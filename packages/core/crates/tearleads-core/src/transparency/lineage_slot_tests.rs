//! Attachment-slot lineage transition tests (`bind`, replacement, `detach`,
//! `blobId` matching, `bindingId` uniqueness, and post-detach re-bind).

use super::kat_tests::kat_slot_id_hash;
use super::lineage_tests::{assert_refused, seed_doc_with_dek, slot_leaf};
use super::*;
use crate::keying::KeyingVerificationCode;

fn seed_bound_slot() -> (String, TransparencyLineageTracker) {
    let slot = kat_slot_id_hash();
    let mut tracker = TransparencyLineageTracker::new(0);
    seed_doc_with_dek(&mut tracker);
    tracker
        .apply_leaf(
            2,
            &slot_leaf(
                &slot,
                "blob-1",
                "bind-1",
                None,
                TransparencyAttachmentEventType::Bind,
                None,
                '4',
            ),
        )
        .unwrap();
    (slot, tracker)
}

#[test]
fn lineage_enforces_attachment_slot_bind_replacement_and_uniqueness() {
    use TransparencyAttachmentEventType::Bind;

    let (slot, mut tracker) = seed_bound_slot();

    // Wrong previousBindingId on replacement fails.
    assert_refused(
        tracker.apply_leaf(
            3,
            &slot_leaf(
                &slot,
                "blob-2",
                "bind-2",
                Some("bind-wrong"),
                Bind,
                Some('4'),
                '5',
            ),
        ),
        KeyingVerificationCode::StalePredecessor,
    );

    tracker
        .apply_leaf(
            3,
            &slot_leaf(
                &slot,
                "blob-2",
                "bind-2",
                Some("bind-1"),
                Bind,
                Some('4'),
                '5',
            ),
        )
        .unwrap();

    // Reusing an earlier bindingId (`bind-1`) via replacement (`bind-1 -> bind-2 -> bind-1`) fails.
    assert_refused(
        tracker.apply_leaf(
            4,
            &slot_leaf(
                &slot,
                "blob-3",
                "bind-1",
                Some("bind-2"),
                Bind,
                Some('5'),
                '6',
            ),
        ),
        KeyingVerificationCode::Equivocation,
    );
}

#[test]
fn lineage_enforces_attachment_slot_detach_blob_match_and_rebind() {
    use TransparencyAttachmentEventType::{Bind, Detach};

    let (slot, mut tracker) = seed_bound_slot();

    // Wrong detach bindingId and wrong detach blobId both fail.
    assert_refused(
        tracker.apply_leaf(
            3,
            &slot_leaf(&slot, "blob-1", "bind-wrong", None, Detach, Some('4'), '5'),
        ),
        KeyingVerificationCode::ObjectMismatch,
    );
    assert_refused(
        tracker.apply_leaf(
            3,
            &slot_leaf(&slot, "blob-wrong", "bind-1", None, Detach, Some('4'), '5'),
        ),
        KeyingVerificationCode::ObjectMismatch,
    );

    tracker
        .apply_leaf(
            3,
            &slot_leaf(&slot, "blob-1", "bind-1", None, Detach, Some('4'), '5'),
        )
        .unwrap();

    // Double detach, non-null previousBindingId on re-bind, and reusing detached bindingId fail.
    assert_refused(
        tracker.apply_leaf(
            4,
            &slot_leaf(&slot, "blob-1", "bind-1", None, Detach, Some('5'), '6'),
        ),
        KeyingVerificationCode::StalePredecessor,
    );
    assert_refused(
        tracker.apply_leaf(
            4,
            &slot_leaf(
                &slot,
                "blob-2",
                "bind-2",
                Some("bind-1"),
                Bind,
                Some('5'),
                '6',
            ),
        ),
        KeyingVerificationCode::InvalidShape,
    );
    assert_refused(
        tracker.apply_leaf(
            4,
            &slot_leaf(&slot, "blob-2", "bind-1", None, Bind, Some('5'), '6'),
        ),
        KeyingVerificationCode::Equivocation,
    );

    tracker
        .apply_leaf(
            4,
            &slot_leaf(&slot, "blob-2", "bind-2", None, Bind, Some('5'), '6'),
        )
        .unwrap();
}

#[test]
fn genesis_slot_replacement_blocks_reusing_cited_previous_binding_id() {
    use TransparencyAttachmentEventType::{Bind, Detach};

    let slot = kat_slot_id_hash();
    let mut tracker = TransparencyLineageTracker::new(1);
    tracker
        .apply_leaf(
            0,
            &slot_leaf(
                &slot,
                "blob-2",
                "bind-2",
                Some("bind-1"),
                Bind,
                Some('1'),
                '2',
            ),
        )
        .unwrap();

    // Reusing `bind-1` cited by the genesis replacement bind fails both directly and after detach.
    assert_refused(
        tracker.apply_leaf(
            1,
            &slot_leaf(
                &slot,
                "blob-3",
                "bind-1",
                Some("bind-2"),
                Bind,
                Some('2'),
                '3',
            ),
        ),
        KeyingVerificationCode::Equivocation,
    );
    tracker
        .apply_leaf(
            1,
            &slot_leaf(&slot, "blob-2", "bind-2", None, Detach, Some('2'), '3'),
        )
        .unwrap();
    assert_refused(
        tracker.apply_leaf(
            2,
            &slot_leaf(&slot, "blob-3", "bind-1", None, Bind, Some('3'), '4'),
        ),
        KeyingVerificationCode::Equivocation,
    );
    tracker
        .apply_leaf(
            2,
            &slot_leaf(&slot, "blob-3", "bind-3", None, Bind, Some('3'), '4'),
        )
        .unwrap();
}
