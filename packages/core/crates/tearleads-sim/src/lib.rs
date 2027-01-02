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
mod app_metadata_root_fixture;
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
mod app_register_tests;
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
mod bolero_seeds_tests;
#[cfg(test)]
mod bolero_tests;
#[cfg(test)]
mod convergence_tests;
#[cfg(test)]
mod invariants_tests;
#[cfg(test)]
mod request_log_tests;
#[cfg(test)]
#[path = "server/server_lane_tests.rs"]
mod server_lane_tests;
#[cfg(test)]
#[path = "server/server_lsn_hints_tests.rs"]
mod server_lsn_hints_tests;
#[cfg(test)]
#[path = "server/server_parity_tests.rs"]
mod server_parity_tests;

pub mod app_device;
mod app_device_genesis;
mod app_edits;
mod app_host;
mod app_multiuser;
mod app_mutations;
mod app_network;
mod app_refresh;
mod app_register;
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
#[path = "server/server_account.rs"]
pub mod server_account;
#[path = "server/server_http.rs"]
pub mod server_http;
#[path = "server/server_http_bindings.rs"]
pub mod server_http_bindings;
#[path = "server/server_http_blobs.rs"]
pub mod server_http_blobs;
#[path = "server/server_http_docs.rs"]
pub mod server_http_docs;
#[path = "server/server_http_docs_pull.rs"]
mod server_http_docs_pull;
#[path = "server/server_org_read_model.rs"]
pub mod server_org_read_model;
#[path = "server/server_projections.rs"]
pub mod server_projections;
#[path = "server/server_types.rs"]
pub mod server_types;
#[path = "server/server_ws.rs"]
pub mod server_ws;
pub mod transparency;

#[path = "server/server_access.rs"]
mod server_access;
#[path = "server/server_attachment_keys.rs"]
mod server_attachment_keys;
#[path = "server/server_discovery.rs"]
mod server_discovery;
#[path = "server/server_key_log.rs"]
mod server_key_log;
#[path = "server/server_mutations.rs"]
mod server_mutations;
#[path = "server/server_mutations_container_create.rs"]
mod server_mutations_container_create;
#[path = "server/server_mutations_containers.rs"]
mod server_mutations_containers;
#[path = "server/server_mutations_doc_create.rs"]
mod server_mutations_doc_create;
#[path = "server/server_mutations_docs.rs"]
mod server_mutations_docs;
#[path = "server/server_mutations_proj.rs"]
mod server_mutations_proj;
#[path = "server/server_org_policy_routes.rs"]
mod server_org_policy_routes;
#[path = "server/server_org_read_model_wire.rs"]
mod server_org_read_model_wire;
#[path = "server/server_refusals.rs"]
mod server_refusals;
#[path = "server/server_register.rs"]
mod server_register;
#[path = "server/server_verify.rs"]
mod server_verify;
#[path = "server/server_ws_hints.rs"]
mod server_ws_hints;

// Only `tests/live_server_parity.rs` uses it, for real requests.
#[cfg(test)]
use tearleads_host as _;

pub use app_device::AppDevice;
pub use app_network::HttpDeliveryMode;
pub use app_register::{AppApi, RequestSession};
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
