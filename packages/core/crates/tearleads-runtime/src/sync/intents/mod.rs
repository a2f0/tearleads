pub(crate) mod sync_failed_tries;
pub(crate) mod sync_intent_documents;
pub(crate) mod sync_intent_eligible;
pub(crate) mod sync_intent_lanes;
pub(crate) mod sync_intent_reconcile;
pub(crate) mod sync_intent_roots;
pub(crate) mod sync_intent_select;
pub(crate) mod sync_refused_moves;
#[cfg(test)]
pub(crate) mod tests_create_adoption_recovery;
#[cfg(test)]
pub(crate) mod tests_intent_replay_and_seed;
#[cfg(test)]
pub(crate) mod tests_intent_replay_extra;
#[cfg(test)]
pub(crate) mod tests_intent_replay_holds;
#[cfg(test)]
pub(crate) mod tests_intent_undo_after_send;
#[cfg(test)]
pub(crate) mod tests_intent_undo_folders;
#[cfg(test)]
pub(crate) mod tests_intent_undo_sync;
#[cfg(test)]
pub(crate) mod tests_pending_sync_cleanup;
#[cfg(test)]
pub(crate) mod tests_pending_sync_status;
#[cfg(test)]
pub(crate) mod tests_replay_guards;
