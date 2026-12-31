//! Wire-boundary parsers for signed folder places, grant lists, restoration
//! batch splitting, folder role identity checks, path access extraction,
//! cited-path reconstruction, and birth-lineage extraction under `sync::crawl`.

pub(crate) mod cited_paths_parse;
pub(in crate::sync) mod cited_paths_wire;
pub(crate) mod lineage_parse;
pub(in crate::sync) mod path_access_parse;
pub(in crate::sync) mod places_parse;
pub(in crate::sync) mod restore_parse;
pub(in crate::sync) mod roles_parse;

#[cfg(test)]
mod lineage_parse_tests;
#[cfg(test)]
mod places_parse_tests;
#[cfg(test)]
mod restore_parse_tests;
#[cfg(test)]
mod roles_parse_tests;
