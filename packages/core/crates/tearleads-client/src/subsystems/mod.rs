//! Pure state machines that the sync engine drives.

/// Reconnect refresh and tree catch-up state machines.
pub mod containers;
/// Removed-slot detach state machine.
pub mod documents;
/// Organization creation state machine.
pub mod identity;
/// Orphan window judgement and single-update isolation state machine (`#3194`).
pub mod loro;

#[cfg(test)]
mod tests;
