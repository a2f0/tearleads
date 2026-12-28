//! Pure, zero-allocation state machine for what a listing, a tombstone, and a
//! signed head prove about where a note is placed.
//!
//! A listing is unsigned. It may say that something changed, and the note then
//! owes a read of its head, but only a verified head moves the note
//! (`docs/developer/client-sdk/document-links.md`). A tombstone hides the note
//! in its folder meanwhile and keeps the link. A row for a folder without a
//! link is a claim, and makes no link.

use crate::repos::tombstone_holds::held_tombstone_retry_delay_ms;

/// After this many refused reads of a head, only a new listing or the user asks
/// again. A note that was really taken away is refused for ever.
pub const MAX_REFUSED_HEAD_READS: i64 = 8;

/// Whether this device has verified the head that a listing names, and its rows
/// show it. If not, the note owes a read, also if the listing is an older one.
///
/// A batched read can verify a head before the rows of the note are written, so
/// `row_hash`, which is written together with the links, has to match as well.
/// `verified` holds the last head verified in each organization that the note
/// was seen in. Rows of a note adopted from a lost answer have none of it, and
/// neither have those that a new device has out of a backup.
#[must_use]
pub fn is_listed_head_proven<'a>(
    listed_hash: &str,
    row_hash: Option<&str>,
    verified: impl IntoIterator<Item = &'a str>,
) -> bool {
    let mut verified = verified.into_iter().peekable();
    row_hash == Some(listed_hash)
        && (verified.peek().is_none() || verified.any(|hash| hash == listed_hash))
}

/// What this device believes about one note in one folder.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PlacementEvidence {
    /// A link, and nothing against it.
    Linked,
    /// A link and a tombstone that no head has refuted: the note is not shown here.
    Hidden {
        /// Number of failed or inconclusive head reads since the tombstone.
        attempts: i64,
    },
    /// A tombstone that does not hide the note. A verified head has refuted it once,
    /// and is asked for again later, because an honest one can lag the listing. Or no
    /// head was asked for since, and something else shows the note meanwhile.
    Disputed {
        /// Number of failed or inconclusive head reads since the tombstone.
        attempts: i64,
    },
    /// No link, but a listing names the note here. A folder that this device lost took
    /// its links along, and is back.
    Claimed {
        /// Number of failed head reads since the claim.
        attempts: i64,
    },
    /// No link.
    Removed,
}

/// What can change a [`PlacementEvidence`].
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PlacementEvent {
    /// A listing has a tombstone newer than the one held.
    TombstoneListed,
    /// The same, while something else waits for a head already: the first read of the
    /// note, or a refused move of this device. The note is shown as before until then.
    TombstoneListedMeanwhile,
    /// A verified head does not name the folder.
    HeadOmitsFolder,
    /// A verified head names the folder.
    HeadNamesFolder,
    /// The server refused the head, or served one that proves nothing.
    HeadRefused,
    /// A listing shows the note here again, not earlier than the tombstone. That
    /// takes the tombstone back. Without a link, it is only a claim.
    ListedAgain,
    /// The user has chosen the folders of the note, which shows it there until the server
    /// has answered. A tombstone that no head has answered asks for one after that, and
    /// still hides the note in a folder that is not among them.
    MovedByUser {
        /// Whether this folder is among the folders chosen by the user.
        is_chosen: bool,
    },
}

/// The one place where the evidence about a placement changes.
///
/// A missing answer is no event: the state stays, and the lane runs again.
#[must_use]
pub const fn next_placement_evidence(
    state: PlacementEvidence,
    event: PlacementEvent,
) -> PlacementEvidence {
    use PlacementEvent as Event;
    use PlacementEvidence as Is;
    match (state, event) {
        (_, Event::HeadOmitsFolder)
        | (Is::Claimed { .. }, Event::TombstoneListed | Event::MovedByUser { .. })
        | (Is::Removed, Event::TombstoneListed | Event::HeadRefused | Event::MovedByUser { .. }) => {
            Is::Removed
        }
        (Is::Claimed { .. } | Is::Removed, Event::ListedAgain) => Is::Claimed { attempts: 0 },
        (Is::Claimed { attempts }, Event::HeadRefused) => Is::Claimed {
            attempts: attempts.saturating_add(1),
        },
        (Is::Linked | Is::Hidden { .. }, Event::TombstoneListed)
        | (
            Is::Hidden { .. },
            Event::TombstoneListedMeanwhile | Event::MovedByUser { is_chosen: false },
        ) => Is::Hidden { attempts: 0 },
        (Is::Disputed { .. }, Event::TombstoneListed)
        | (Is::Hidden { .. }, Event::MovedByUser { is_chosen: true })
        | (_, Event::TombstoneListedMeanwhile) => Is::Disputed { attempts: 0 },
        (Is::Disputed { .. }, Event::MovedByUser { .. }) => state,
        (Is::Hidden { attempts } | Is::Disputed { attempts }, Event::HeadNamesFolder) => {
            Is::Disputed {
                attempts: attempts.saturating_add(1),
            }
        }
        (Is::Hidden { attempts }, Event::HeadRefused) => Is::Hidden {
            attempts: attempts.saturating_add(1),
        },
        (Is::Disputed { attempts }, Event::HeadRefused) => Is::Disputed {
            attempts: attempts.saturating_add(1),
        },
        (Is::Linked | Is::Claimed { .. } | Is::Removed, Event::HeadNamesFolder)
        | (Is::Linked, Event::HeadRefused | Event::MovedByUser { .. })
        | (_, Event::ListedAgain) => Is::Linked,
    }
}

/// When the head of a held note is to be read again, in milliseconds after the
/// last attempt. `None` if only a new listing or the user asks again.
#[must_use]
pub fn next_head_read_delay_ms(state: PlacementEvidence) -> Option<i64> {
    let attempts = match state {
        PlacementEvidence::Hidden { attempts }
        | PlacementEvidence::Disputed { attempts }
        | PlacementEvidence::Claimed { attempts } => attempts,
        PlacementEvidence::Linked | PlacementEvidence::Removed => return None,
    };
    if attempts == 0 {
        return Some(0);
    }
    (attempts < MAX_REFUSED_HEAD_READS).then(|| held_tombstone_retry_delay_ms(attempts))
}
