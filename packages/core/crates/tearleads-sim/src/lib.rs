//! Pure-Rust seeded deterministic multi-device and adversarial-API sync
//! simulator asserting Tearleads TLA+ safety invariants directly on the
//! production `tearleads-engine`, `tearleads-client`, `tearleads-core`, and
//! `tearleads-sqlite` crates.

#[cfg(test)]
mod adversarial_realtime_tests;
#[cfg(test)]
mod adversarial_tests;
#[cfg(test)]
mod bolero_tests;
#[cfg(test)]
mod convergence_tests;
#[cfg(test)]
mod request_log_tests;
#[cfg(test)]
mod server_lane_tests;

pub mod cluster;
pub mod device;
pub mod device_crypto;
pub mod device_executor;
pub mod device_keys;
pub mod device_ops;
pub mod device_rebase;
pub mod error;
pub mod invariants;
pub mod request_log;
pub mod rng;
mod server_discovery;
pub mod server_http;
pub mod server_http_bindings;
pub mod server_http_blobs;
pub mod server_http_docs;
pub mod server_types;
pub mod server_ws;

pub use cluster::{SIM_CONTAINER_ID, SIM_DOC_ID, SIM_ORG_ID, SimAction, SimCluster};
pub use device::SimDevice;
pub use device_crypto::{ClusterTrustPlane, DeviceIdentityKeys};
pub use device_executor::SimLaneExecutor;
pub use error::SimError;
pub use invariants::{InvariantExpectations, assert_all_invariants, assert_cluster_converged};
pub use request_log::{
    RequestBudget, RequestMark, SimRequestLog, SimRequestOutcome, SimRequestRecord,
    summarize_requests,
};
pub use rng::{SimClock, SimRng, TempSimDir};
pub use server_http::{SIM_API_ORIGIN, SIM_R2_ORIGIN, SimHttpPort};
pub use server_types::{FaultSchedule, SimAuditLog, SimServer};
pub use server_ws::SimWebSocketPort;
