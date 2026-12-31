//! Wire-boundary parsers for signed folder places, grant lists, parent-path
//! summaries, and listing-settlement epochs under `sync::crawl`.

pub(in crate::sync) mod places_parse;

#[cfg(test)]
mod places_parse_tests;
