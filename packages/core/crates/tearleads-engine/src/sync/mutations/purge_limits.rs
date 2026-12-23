//! How long one run of a confirmed deletion may be.

/// The requests that one step stays below: a folder, a document, or one of the
/// folders that a document is taken out of.
const ITEM_REQUESTS: usize = 8;

/// Whether a run can take one more step. A workflow that runs out of requests
/// fails and undoes its local changes.
pub(super) const fn has_room(requests_sent: usize, max_requests: usize) -> bool {
    requests_sent + ITEM_REQUESTS <= max_requests
}

/// How long a run begins new steps. Its caller waits 30 seconds for it, and the
/// step that is under way by then still has to end.
const RUN_MS: u64 = 15_000;

/// How many requests a run sends at most. It starts over after each answer and
/// prepares again what it did before, so several short runs take less time than
/// a long one.
const RUN_REQUESTS: usize = 24;

/// How many folders a run can still delete, one request for each, after it has read
/// them all in one. It does not go by the time that is left: a run that starts over
/// has to read the same folders again.
pub(super) const fn folders_to_read(requests_sent: usize) -> usize {
    RUN_REQUESTS.saturating_sub(ITEM_REQUESTS + requests_sent)
}

/// The requests that a run may send if it has had `answered` answers in
/// `elapsed_ms`. Once its time is up, no step begins after the last answer. What
/// was decided before that answer stays as it was when the run starts over. A run
/// without an answer has only just begun, whatever the clock says.
#[must_use]
pub const fn purge_request_limit(answered: usize, elapsed_ms: u64) -> usize {
    let last = answered + ITEM_REQUESTS - 1;
    if answered == 0 || elapsed_ms < RUN_MS || RUN_REQUESTS < last {
        RUN_REQUESTS
    } else {
        last
    }
}
