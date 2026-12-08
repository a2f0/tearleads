//! Headless Rust store state machines partitioned across ViewModel slices
//! (`DocumentHistory`, `SyncQueues`, `Explorer`, `DocumentSession`, `Contacts`,
//! `OrgManager`).

pub mod documents;
pub mod explorer;
pub mod history;
pub mod history_actions;
pub mod history_verification;
pub mod org_contacts;
pub mod queues;

#[cfg(test)]
mod tests;
