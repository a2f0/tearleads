//! Wire-boundary parsers for signed folder places, grant lists, restoration
//! batch splitting, folder role identity checks, and birth-lineage verification
//! under `sync::crawl`.

pub(crate) mod lineage_parse;
pub(in crate::sync) mod places_parse;
pub(in crate::sync) mod restore_parse;
pub(in crate::sync) mod roles_parse;

#[cfg(test)]
mod places_parse_tests;
#[cfg(test)]
mod slice4_parse_tests;
