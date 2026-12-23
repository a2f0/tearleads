//! Every transition of the evidence about a note's place.

use super::PlacementEvent as Event;
use super::PlacementEvidence::{self, Claimed, Disputed, Hidden, Linked, Removed};
use super::{
    MAX_REFUSED_HEAD_READS, is_listed_head_proven, next_head_read_delay_ms, next_placement_evidence,
};

const MINUTE_MS: i64 = 60 * 1000;

#[test]
fn a_listed_head_is_proven_only_if_verified_and_written() {
    let is_proven = |listed, row| is_listed_head_proven(listed, row, ["head-4"]);
    assert!(is_proven("head-4", Some("head-4")));
    // The head was verified in a batch, and the app closed before its links were written.
    assert!(!is_proven("head-4", Some("head-3")));
    assert!(!is_proven("head-4", None));
    // An older listing, and another head.
    assert!(!is_proven("head-3", Some("head-4")));
    assert!(!is_proven("head-5", Some("head-4")));
    // The rows hold a listed hash that nobody verified.
    assert!(!is_proven("head-3", Some("head-3")));
    assert!(!is_proven("head-5", Some("head-5")));
    // A note adopted from a lost answer has no verified head but its row.
    assert!(is_listed_head_proven("head-1", Some("head-1"), []));
    assert!(!is_listed_head_proven("head-2", Some("head-1"), []));
}

#[test]
fn only_a_verified_head_removes_a_placement() {
    let states = [
        Linked,
        Hidden { attempts: 3 },
        Disputed { attempts: 3 },
        Claimed { attempts: 3 },
        Removed,
    ];
    let after = |event| states.map(|state| next_placement_evidence(state, event));
    assert_eq!(after(Event::HeadOmitsFolder), [Removed; 5]);
    assert_eq!(
        after(Event::TombstoneListed),
        [
            Hidden { attempts: 0 },
            Hidden { attempts: 0 },
            Disputed { attempts: 0 },
            Removed,
            Removed
        ]
    );
    let waits = Disputed { attempts: 0 };
    let listed = after(Event::TombstoneListedMeanwhile);
    assert_eq!(listed, [waits, Hidden { attempts: 0 }, waits, waits, waits]);
    assert_eq!(
        after(Event::HeadNamesFolder),
        [
            Linked,
            Disputed { attempts: 4 },
            Disputed { attempts: 4 },
            Linked,
            Linked
        ]
    );
    assert_eq!(
        after(Event::HeadRefused),
        [
            Linked,
            Hidden { attempts: 4 },
            Disputed { attempts: 4 },
            Claimed { attempts: 4 },
            Removed
        ]
    );
    let claim = Claimed { attempts: 0 };
    let listed = after(Event::ListedAgain);
    assert_eq!(listed, [Linked, Linked, Linked, claim, claim]);
    let refuted = Disputed { attempts: 3 };
    let moved = after(Event::MovedByUser { is_chosen: true });
    assert_eq!(moved, [Linked, waits, refuted, Removed, Removed]);
    // The folder still hides the note, and its head may be asked for again.
    let moved = after(Event::MovedByUser { is_chosen: false });
    let hidden = Hidden { attempts: 0 };
    assert_eq!(moved, [Linked, hidden, refuted, Removed, Removed]);
}

#[test]
fn a_refused_head_is_asked_for_eight_times() {
    let mut state = next_placement_evidence(Linked, Event::TombstoneListed);
    let mut delays = Vec::new();
    // One more than eight, and not without end.
    for _ in 0..=MAX_REFUSED_HEAD_READS {
        let Some(delay) = next_head_read_delay_ms(state) else {
            break;
        };
        delays.push(delay / MINUTE_MS);
        state = next_placement_evidence(state, Event::HeadRefused);
    }
    assert_eq!(delays, [0, 15, 30, 60, 120, 240, 480, 960]);
    assert_eq!(
        state,
        Hidden {
            attempts: MAX_REFUSED_HEAD_READS
        }
    );
    // A new tombstone asks again, and a note that was shown stays shown.
    let asked = |state: PlacementEvidence| {
        let state = next_placement_evidence(state, Event::TombstoneListed);
        (state, next_head_read_delay_ms(state))
    };
    assert_eq!(asked(state), (Hidden { attempts: 0 }, Some(0)));
    assert_eq!(
        asked(Disputed { attempts: 8 }),
        (Disputed { attempts: 0 }, Some(0))
    );
    let delays = [0, 1, 7, 8].map(|attempts| next_head_read_delay_ms(Claimed { attempts }));
    let minutes = delays.map(|delay| delay.map(|delay| delay / MINUTE_MS));
    assert_eq!(minutes, [Some(0), Some(15), Some(960), None]);
    assert_eq!(next_head_read_delay_ms(Linked), None);
    assert_eq!(next_head_read_delay_ms(Removed), None);
}
