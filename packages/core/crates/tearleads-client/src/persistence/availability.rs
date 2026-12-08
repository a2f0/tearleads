//! Database error classification (`busy`, `unavailable`, `failed`) over a
//! bounded cause chain.

/// Classification of a failed local SQLite operation.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum DatabaseFailureKind {
    /// Another connection held a transaction past the worker lease wait bound.
    Busy,
    /// The database handle or worker was torn down underneath the caller.
    Unavailable,
    /// Any other domain or SQL failure belonging to the caller's own work.
    Failed,
}

/// Bounded cause-chain depth inspected for busy refusals.
pub const BUSY_CAUSE_DEPTH_LIMIT: usize = 8;

const DESTROYED_DATABASE_CLIENT_MESSAGES: &[&str] = &[
    "Database client is unavailable.",
    "Database worker client has been destroyed.",
    "Database worker failed.",
    "DB has been closed.",
];

/// Classifies an error-message cause chain into [`DatabaseFailureKind`].
///
/// Busy detection runs first over at most [`BUSY_CAUSE_DEPTH_LIMIT`] messages
/// matching `busy_message`; otherwise an explicit `DatabaseUnavailableError`
/// instance or destroyed-worker message classifies as
/// [`DatabaseFailureKind::Unavailable`].
#[must_use]
pub fn classify_database_error_chain(
    messages: &[String],
    has_unavailable_error_instance: bool,
    busy_message: &str,
) -> DatabaseFailureKind {
    if !busy_message.is_empty()
        && messages
            .iter()
            .take(BUSY_CAUSE_DEPTH_LIMIT)
            .any(|msg| msg.contains(busy_message))
    {
        return DatabaseFailureKind::Busy;
    }

    if has_unavailable_error_instance
        || messages.iter().any(|msg| {
            DESTROYED_DATABASE_CLIENT_MESSAGES
                .iter()
                .any(|needle| msg.contains(needle))
        })
    {
        return DatabaseFailureKind::Unavailable;
    }

    DatabaseFailureKind::Failed
}
