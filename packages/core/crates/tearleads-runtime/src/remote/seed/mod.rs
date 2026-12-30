#[cfg(feature = "dev-services")]
pub(crate) mod commands_seed;
#[cfg_attr(not(feature = "dev-services"), path = "proto_remote_seed_off.rs")]
pub(crate) mod proto_remote_seed;
#[cfg(feature = "dev-services")]
pub(crate) mod proto_vfs;
#[cfg(all(test, feature = "dev-services"))]
pub(crate) mod tests_proto_vfs;
#[cfg(all(test, feature = "dev-services"))]
pub(crate) mod tests_proto_vfs_extra;
#[cfg(all(test, feature = "dev-services"))]
pub(crate) mod tests_seed_contacts_slot;
#[cfg(all(test, feature = "dev-services"))]
pub(crate) mod tests_seed_local;
