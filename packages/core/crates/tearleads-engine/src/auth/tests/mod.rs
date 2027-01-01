//! Unit and integration tests for `crate::auth`.

pub(crate) mod auth_device_descriptor_peer_tests;
pub(crate) mod auth_device_descriptor_tests;
pub(crate) mod auth_device_descriptor_vectors_tests;
pub(crate) mod auth_device_enrollment_tests;
pub(crate) mod auth_device_field_update_tests;
pub(crate) mod auth_device_genesis_test_helpers;
pub(crate) mod auth_device_pairing_tests;
pub(crate) mod auth_device_pin_and_edge_tests;
pub(crate) mod auth_device_recovery_tests;
pub(crate) mod auth_device_security_tests;
pub(crate) mod auth_enrolled_signer_tests;
mod auth_joined_device_tests;
#[cfg(feature = "billing")]
pub(crate) mod auth_org_create_restore_tests;
pub(crate) mod auth_org_create_stale_device_tests;
pub(crate) mod auth_register_tests;
pub(crate) mod auth_root_pop_tests;
pub(crate) mod auth_two_factor_sessions_tests;
