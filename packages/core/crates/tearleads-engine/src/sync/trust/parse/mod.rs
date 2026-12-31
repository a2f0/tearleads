//! Explicit wire-JSON parsing boundary modules for [`super`].

pub(crate) mod auth_parse;
pub(crate) mod device_chain_parse;
pub(crate) mod principal_policy_parse;
pub(crate) mod principal_policy_wire;
pub(crate) mod root_proof_parse;
pub(crate) mod served_org_parse;
pub(in crate::sync) mod trust_projection_parse;
