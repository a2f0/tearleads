//! Sans-I/O local SQLite persistence helpers: migration ledger classification,
//! database availability classification, FTS5 hybrid search parsing & snippet
//! highlighting, and document search/calendar projection normalization.

/// Database failure classification (`busy`, `unavailable`, `failed`).
pub mod availability;
/// Calendar projection validation, ISO date/time checks, and item deduplication.
pub mod calendar;
/// Local SQLite schema migration ledger validation and state classification.
pub mod migrations;
mod nfd;
/// Document search projection text normalization and secret-field filtering.
pub mod projections;
/// FTS5 hybrid query parsing and NFD diacritic folding.
pub mod search;
/// Diacritic-folded search match highlighting and windowed snippets.
pub mod snippets;
mod unicode_mn;

#[cfg(test)]
mod tests;
