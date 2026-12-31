//! Pure-Rust seeded deterministic multi-device and adversarial-API sync
//! simulator asserting Tearleads TLA+ safety invariants directly on the
//! production `tearleads-engine`, `tearleads-client`, `tearleads-core`, and
//! `tearleads-sqlite` crates.

#[cfg(test)]
mod adversarial_realtime_tests;
#[cfg(test)]
mod adversarial_tests;
#[cfg(test)]
mod app_atomicity_tests;
#[cfg(test)]
mod app_authz_parity_tests;
#[cfg(test)]
mod app_damaged_name_tests;
#[cfg(test)]
mod app_device_tests;
#[cfg(test)]
mod app_multiuser_tests;
#[cfg(test)]
mod app_mutation_tests;
#[cfg(test)]
mod app_org_read_model_tests;
#[cfg(test)]
mod app_parity_tests;
#[cfg(test)]
mod app_recovery_tests;
#[cfg(test)]
mod app_refresh_tests;
#[cfg(test)]
mod app_restart_tests;
#[cfg(test)]
mod app_scenario_fixture;
#[cfg(test)]
mod app_scenario_tests;
#[cfg(test)]
mod app_slice_tests;
#[cfg(test)]
mod attribution;
#[cfg(test)]
mod attribution_lost_ack_parity_tests;
#[cfg(test)]
mod attribution_parity_tests;
#[cfg(test)]
mod attribution_verify_backfill_tests;
#[cfg(test)]
mod bolero_multiuser_tests;
#[cfg(test)]
mod bolero_tests;
#[cfg(test)]
mod convergence_tests;
#[cfg(test)]
mod request_log_tests;
#[cfg(test)]
mod server_lane_tests;
#[cfg(test)]
mod server_lsn_hints_tests;
#[cfg(test)]
mod server_parity_tests;

pub mod app_device;
mod app_device_genesis;
mod app_edits;
mod app_host;
mod app_multiuser;
mod app_mutations;
mod app_network;
mod app_refresh;
mod app_rpc;
mod app_seed;
mod app_seed_document;
pub mod app_slices;
pub mod app_world;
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
pub mod server_account;
pub mod server_http;
pub mod server_http_bindings;
pub mod server_http_blobs;
pub mod server_http_docs;
mod server_http_docs_pull;
pub mod server_org_read_model;
pub mod server_projections;
pub mod server_types;
pub mod server_ws;
pub mod transparency;

mod server_access;
mod server_discovery;
mod server_mutations;
mod server_mutations_containers;
mod server_mutations_doc_create;
mod server_mutations_docs;
mod server_mutations_proj;
mod server_org_policy_routes;
mod server_org_read_model_wire;
mod server_verify;
mod server_ws_hints;

pub use app_device::AppDevice;
pub use app_network::HttpDeliveryMode;
pub use app_slices::{SliceParams, SliceSnapshot};
pub use app_world::AppWorld;
pub use cluster::{SIM_CONTAINER_ID, SIM_DOC_ID, SIM_ORG_ID, SimAction, SimCluster};
pub use device::{SimDevice, SimDeviceConfig};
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
pub use server_verify::parse_wal_lsn;
pub use server_ws::SimWebSocketPort;
pub use transparency::{
    SIM_TRANSPARENCY_LOG_ID, SimTransparencyAudit, SimTransparencyConfig, SimTransparencyLog,
    TransparencyFault, TransparencyFaultRule,
};
