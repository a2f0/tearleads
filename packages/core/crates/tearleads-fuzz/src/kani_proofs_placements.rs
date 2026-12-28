//! Direct Kani bounded model-checking proof harnesses for held placement
//! evidence transitions (`tearleads-client::sync::placement_evidence`) and
//! fail-closed permanent-deletion placement preconditions
//! (`tearleads-client::sync::purge_placement_decisions`).

use tearleads_client::repos::tombstone_holds::{
    HELD_TOMBSTONE_MAX_BACKOFF_DOUBLINGS, HELD_TOMBSTONE_RETRY_INTERVAL_MS,
};
use tearleads_client::sync::placement_evidence::{
    MAX_REFUSED_HEAD_READS, PlacementEvent, PlacementEvidence, is_listed_head_proven,
    next_head_read_delay_ms, next_placement_evidence,
};
use tearleads_client::sync::purge_placement_decisions::{
    FolderPurgeHoldCheck, RootTrashCheckPlan, decide_folder_purge_hold, decide_root_trash_check,
    document_remains_in_purge_selection, purge_placement_path_holds,
};

const fn hash_token(tag: u8) -> &'static str {
    match tag % 3 {
        0 => "h0",
        1 => "h1",
        _ => "h2",
    }
}

const fn decode_evidence(tag: u8, attempts: i64) -> PlacementEvidence {
    match tag % 5 {
        0 => PlacementEvidence::Linked,
        1 => PlacementEvidence::Hidden { attempts },
        2 => PlacementEvidence::Disputed { attempts },
        3 => PlacementEvidence::Claimed { attempts },
        _ => PlacementEvidence::Removed,
    }
}

const fn decode_event(tag: u8) -> PlacementEvent {
    match tag % 8 {
        0 => PlacementEvent::TombstoneListed,
        1 => PlacementEvent::TombstoneListedMeanwhile,
        2 => PlacementEvent::HeadOmitsFolder,
        3 => PlacementEvent::HeadNamesFolder,
        4 => PlacementEvent::HeadRefused,
        5 => PlacementEvent::ListedAgain,
        6 => PlacementEvent::MovedByUser { is_chosen: true },
        _ => PlacementEvent::MovedByUser { is_chosen: false },
    }
}

const fn is_linked_evidence(state: PlacementEvidence) -> bool {
    matches!(
        state,
        PlacementEvidence::Linked
            | PlacementEvidence::Hidden { .. }
            | PlacementEvidence::Disputed { .. }
    )
}

/// Proves link-removal safety, unlinked-to-`Linked` safety (and the explicit
/// `TombstoneListedMeanwhile` non-link-writing hold transition), disputed
/// non-regression, saturating retry counts, and bounded monotonic retry backoff
/// for `next_placement_evidence` and `next_head_read_delay_ms`.
///
/// # Panics
/// Panics if an unsigned listing removes a link or transitions an unlinked
/// placement directly to `Linked`, if a refuted tombstone regresses to hidden,
/// or if retry backoff overflows or exceeds the configured cap.
pub fn prove_held_placement_evidence_safety_and_backoff(
    state_tag: u8,
    attempts: i64,
    event_tag: u8,
) {
    let state = decode_evidence(state_tag, attempts);
    let event = decode_event(event_tag);
    let next = next_placement_evidence(state, event);

    // Verified head omitting the folder always removes the placement.
    if event == PlacementEvent::HeadOmitsFolder {
        assert_eq!(next, PlacementEvidence::Removed);
    }

    // Security invariant: an unsigned listing, refused head, or user move
    // never removes a verified link; only HeadOmitsFolder does.
    if is_linked_evidence(state) {
        assert_eq!(
            next == PlacementEvidence::Removed,
            event == PlacementEvent::HeadOmitsFolder
        );
    }

    // Security invariant: an unlinked placement (Claimed/Removed) transitions
    // directly to `Linked` ONLY on a verified `HeadNamesFolder`. The sole other
    // transition into `is_linked_evidence` is `TombstoneListedMeanwhile` ->
    // `Disputed { attempts: 0 }`, which holds an unlinked tombstone without
    // writing a SQLite link row (`store_evidence` writes no link).
    if !is_linked_evidence(state) {
        assert_eq!(
            next == PlacementEvidence::Linked,
            event == PlacementEvent::HeadNamesFolder
        );
        if is_linked_evidence(next) {
            assert!(
                (event == PlacementEvent::HeadNamesFolder && next == PlacementEvidence::Linked)
                    || (event == PlacementEvent::TombstoneListedMeanwhile
                        && next == PlacementEvidence::Disputed { attempts: 0 })
            );
        }
    }

    // Once refuted/shown (Disputed), no event may silently regress back to Hidden.
    if matches!(state, PlacementEvidence::Disputed { .. }) {
        assert!(!matches!(next, PlacementEvidence::Hidden { .. }));
    }

    // HeadRefused preserves the variant class and saturates without overflow.
    if event == PlacementEvent::HeadRefused {
        let expected_attempts = attempts.saturating_add(1);
        let expected_next = match state {
            PlacementEvidence::Linked => PlacementEvidence::Linked,
            PlacementEvidence::Removed => PlacementEvidence::Removed,
            PlacementEvidence::Hidden { .. } => PlacementEvidence::Hidden {
                attempts: expected_attempts,
            },
            PlacementEvidence::Disputed { .. } => PlacementEvidence::Disputed {
                attempts: expected_attempts,
            },
            PlacementEvidence::Claimed { .. } => PlacementEvidence::Claimed {
                attempts: expected_attempts,
            },
        };
        assert_eq!(next, expected_next);
    }

    // Backoff schedule invariants across all i64 attempt values.
    let max_delay = HELD_TOMBSTONE_RETRY_INTERVAL_MS << HELD_TOMBSTONE_MAX_BACKOFF_DOUBLINGS;
    let delay = next_head_read_delay_ms(state);
    match state {
        PlacementEvidence::Linked | PlacementEvidence::Removed => assert_eq!(delay, None),
        PlacementEvidence::Hidden { attempts: a }
        | PlacementEvidence::Disputed { attempts: a }
        | PlacementEvidence::Claimed { attempts: a } => {
            if a == 0 {
                assert_eq!(delay, Some(0));
            } else if a >= MAX_REFUSED_HEAD_READS {
                assert_eq!(delay, None);
            } else {
                assert!(delay.is_some());
                if let Some(d) = delay {
                    assert!(d >= HELD_TOMBSTONE_RETRY_INTERVAL_MS);
                    assert!(d <= max_delay);
                    if a >= 1 && a + 1 < MAX_REFUSED_HEAD_READS {
                        let next_delay = next_head_read_delay_ms(decode_evidence(state_tag, a + 1));
                        assert!(next_delay.is_some_and(|nd| nd >= d));
                    }
                }
            }
        }
    }
}

#[cfg(kani)]
#[kani::proof]
#[kani::unwind(4)]
fn kani_held_placement_evidence_safety_and_backoff_bounds() {
    prove_held_placement_evidence_safety_and_backoff(kani::any(), kani::any(), kani::any());
}

/// Proves that `is_listed_head_proven` requires BOTH a matching written
/// `row_hash` AND (empty verified history or a matching verified head).
///
/// # Panics
/// Panics if an unwritten or unverified listed head is treated as proven.
pub fn prove_listed_head_proven(
    listed_tag: u8,
    row_tag: u8,
    verified_len: u8,
    v0_tag: u8,
    v1_tag: u8,
) {
    let listed = hash_token(listed_tag);
    let row = match row_tag % 4 {
        0 => None,
        1 => Some(hash_token(0)),
        2 => Some(hash_token(1)),
        _ => Some(hash_token(2)),
    };
    let v0 = hash_token(v0_tag);
    let v1 = hash_token(v1_tag);
    let verified_one = [v0];
    let verified_two = [v0, v1];
    let verified_slice: &[&str] = match verified_len % 3 {
        0 => &[],
        1 => &verified_one,
        _ => &verified_two,
    };

    let proven = is_listed_head_proven(listed, row, verified_slice.iter().copied());
    let expected =
        row == Some(listed) && (verified_slice.is_empty() || verified_slice.contains(&listed));
    assert_eq!(proven, expected);
}

#[cfg(kani)]
#[kani::proof]
#[kani::unwind(6)]
fn kani_listed_head_proven_requires_verified_and_written_match() {
    prove_listed_head_proven(
        kani::any(),
        kani::any(),
        kani::any(),
        kani::any(),
        kani::any(),
    );
}

/// Proves fail-closed preconditions for permanent deletion placement checks:
/// - `purge_placement_path_holds`
/// - `document_remains_in_purge_selection`
/// - `decide_folder_purge_hold`
/// - `decide_root_trash_check`
///
/// # Panics
/// Panics if a missing/mismatched signed root or Trash passes, a Recovery or
/// escaped document stays eligible for purge, or a non-Trash subfolder reuses a
/// cached container projection.
pub fn prove_purge_placement_fail_closed_preconditions(flags: u8, was_sent_tag: u8) {
    let expects_root = (flags & 0x01) != 0;
    let root_matches = (flags & 0x02) != 0;
    let expects_trash = (flags & 0x04) != 0;
    let trash_matches = (flags & 0x08) != 0;
    let current_empty = (flags & 0x10) != 0;
    let all_in_expected = (flags & 0x20) != 0;
    let is_root = (flags & 0x40) != 0;
    let has_cached = (flags & 0x80) != 0;

    let holds =
        purge_placement_path_holds(expects_root, root_matches, expects_trash, trash_matches);
    if expects_root && !root_matches {
        assert!(!holds);
    }
    if expects_trash && !trash_matches {
        assert!(!holds);
    }
    assert_eq!(
        holds,
        (!expects_root || root_matches) && (!expects_trash || trash_matches)
    );

    let remains = document_remains_in_purge_selection(current_empty, all_in_expected);
    if current_empty || !all_in_expected {
        assert!(!remains);
    } else {
        assert!(remains);
    }

    let was_sent = match was_sent_tag % 3 {
        0 => None,
        1 => Some(false),
        _ => Some(true),
    };
    let folder_check = decide_folder_purge_hold(was_sent, is_root);
    match was_sent {
        None => assert_eq!(folder_check, FolderPurgeHoldCheck::Refuse),
        Some(false) => assert_eq!(
            folder_check,
            if is_root {
                FolderPurgeHoldCheck::AllowUnsentRoot
            } else {
                FolderPurgeHoldCheck::Refuse
            }
        ),
        Some(true) => assert_eq!(folder_check, FolderPurgeHoldCheck::VerifySignedProjection),
    }

    let trash_plan = decide_root_trash_check(expects_root, expects_trash, is_root, has_cached);
    // Security invariant: cached projection may ONLY be reused when the selected
    // root IS the Trash itself (which never moves); any subfolder inside Trash
    // must fetch and verify a live signed projection.
    assert_eq!(
        trash_plan == RootTrashCheckPlan::UseCachedTrashProjection,
        expects_root && expects_trash && is_root && has_cached
    );
    if expects_root && expects_trash && !is_root {
        assert_eq!(trash_plan, RootTrashCheckPlan::FetchAndVerifyRoot);
    }
}

#[cfg(kani)]
#[kani::proof]
#[kani::unwind(4)]
fn kani_purge_placement_fail_closed_preconditions() {
    prove_purge_placement_fail_closed_preconditions(kani::any(), kani::any());
}

#[cfg(test)]
#[test]
fn kani_predicate_held_placement_evidence_safety_and_backoff() {
    let boundary_attempts = [i64::MIN, -1, 0, 1, 7, 8, 9, i64::MAX - 1, i64::MAX];
    for packed in 0_u8..(5 * 8) {
        for attempts in boundary_attempts {
            prove_held_placement_evidence_safety_and_backoff(packed % 5, attempts, packed / 5);
        }
    }
    bolero::check!()
        .with_type::<(u8, i64, u8)>()
        .for_each(|(st, attempts, ev)| {
            prove_held_placement_evidence_safety_and_backoff(*st, *attempts, *ev);
        });
}

#[cfg(test)]
#[test]
fn kani_predicate_listed_head_proven() {
    for head_pair in 0_u8..(3 * 4) {
        for ver_triple in 0_u8..(3 * 3 * 3) {
            prove_listed_head_proven(
                head_pair % 3,
                head_pair / 3,
                ver_triple % 3,
                (ver_triple / 3) % 3,
                ver_triple / 9,
            );
        }
    }
    bolero::check!()
        .with_type::<(u8, u8, u8, u8, u8)>()
        .for_each(|(l, r, len, v0, v1)| prove_listed_head_proven(*l, *r, *len, *v0, *v1));
}

#[cfg(test)]
#[test]
fn kani_predicate_purge_placement_fail_closed_preconditions() {
    for flags in 0..=u8::MAX {
        for ws in 0..3_u8 {
            prove_purge_placement_fail_closed_preconditions(flags, ws);
        }
    }
    bolero::check!()
        .with_type::<(u8, u8)>()
        .for_each(|(flags, ws)| prove_purge_placement_fail_closed_preconditions(*flags, *ws));
}
