//! Notes that a listing says have left a folder.
//!
//! A listing is not signed, so it only asks the question. It hides the note in the
//! folder and keeps the link, and the note's signed head answers: that alone moves
//! a note, gives a right to it, or takes one away. A note that no folder shows
//! meanwhile is in Recovery.

#[cfg(test)]
#[path = "held_placements_change_fixture.rs"]
mod change_fixture;
#[path = "coordinator_held_placements.rs"]
mod coordinator_held_placements;
#[path = "held_placements_evidence.rs"]
mod evidence;
#[cfg(test)]
#[path = "held_placements_fixtures.rs"]
mod fixtures;
#[cfg(test)]
#[path = "held_placements_in_flight_tests.rs"]
mod in_flight_tests;
#[path = "held_placements_known.rs"]
mod known;
#[path = "held_placements_listing.rs"]
mod listing;
#[cfg(test)]
#[path = "held_placements_listing_tests.rs"]
mod listing_tests;
#[cfg(test)]
#[path = "held_placements_own_move_tests.rs"]
mod own_move_tests;
#[path = "held_placements_parse.rs"]
mod parse;
#[path = "held_placements_places.rs"]
mod places;
#[path = "held_placements_settle.rs"]
mod settle;
#[cfg(test)]
#[path = "held_placements_settle_tests.rs"]
mod settle_tests;
#[path = "step_held_placements.rs"]
mod step_held_placements;
#[cfg(test)]
#[path = "step_held_placements_tests.rs"]
mod step_held_placements_tests;

pub(in crate::sync) use known::{is_hidden_since, list_holds_known_to};
pub(in crate::sync) use listing::{
    hold_listed_tombstones, show_listed_placement, shows_listed_head,
};
pub(in crate::sync) use parse::KNOWN_HOLDS;
pub use parse::VerifiedDocumentHeadRef;
pub(crate) use parse::note_known_holds;
pub use places::asks_when_opened;
pub(in crate::sync) use settle::{
    cached_head_for_sync, decide_places_by_head, forget_deleted_note, is_held_head_current,
    owes_newer_head, store_own_link_set,
};
pub(crate) use settle::{make_way_for_own_move, settle_document_by_verified_head};
pub use step_held_placements::{HeldPlacementOutcome, HeldPlacementStep};
