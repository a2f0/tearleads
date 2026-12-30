//! Folders that this device lost and that are shared with the user again.
//!
//! A listing is not signed, so it only asks the question. The folder's signed
//! state answers it, and that alone lifts the fence of a removed folder.

#[path = "container_restore_answer.rs"]
pub(in crate::sync) mod container_restore_answer;
#[path = "containers_batch_entry.rs"]
pub(in crate::sync) mod containers_batch_entry;
#[path = "containers_fence.rs"]
pub(in crate::sync) mod containers_fence;
#[path = "containers_lane_parents.rs"]
pub(in crate::sync) mod containers_lane_parents;
#[path = "containers_restore.rs"]
pub(in crate::sync) mod containers_restore;
#[path = "coordinator_restorations.rs"]
pub(in crate::sync) mod coordinator_restorations;
#[path = "step_container_restore.rs"]
mod step_container_restore;
#[cfg(test)]
#[path = "step_container_restore_batch_tests.rs"]
mod step_container_restore_batch_tests;
#[cfg(test)]
#[path = "step_container_restore_fixtures.rs"]
mod step_container_restore_fixtures;
#[cfg(test)]
#[path = "step_container_restore_group_tests.rs"]
mod step_container_restore_group_tests;
#[cfg(test)]
#[path = "step_container_restore_tests.rs"]
mod step_container_restore_tests;

pub use step_container_restore::{
    ContainerRestorationOutcome, ContainerRestorationStep, RestorationResult,
};
