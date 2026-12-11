//! Headless Rust document-type catalog, calendar recurrence engine, to-do
//! fractional ordering/recurrence, and document view/editing state machines.

/// Pure Gregorian calendar recurrence expansion and representative lookup.
pub mod calendar;
/// Document kind catalog, MIME inference, and file-import classification.
pub mod catalog;
/// Calendar document editor, PDF preview, and primary save state machines.
pub mod editor_machines;
/// Pure Gregorian ISO-8601 (`YYYY-MM-DD`) civil date arithmetic.
pub mod iso_date;
/// Structured document editing and to-do list view state machines.
pub mod machines;
#[cfg(test)]
mod projector_rpc_tests;
#[cfg(test)]
mod tests;
/// Fractional base-62 to-do order keys and to-do recurrence arithmetic.
pub mod todo;
