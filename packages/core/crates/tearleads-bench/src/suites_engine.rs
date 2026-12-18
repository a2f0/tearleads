//! The `engine` suite: every group of `engine.*` benchmarks. A group's
//! fixtures are built only when `--filter` selects one of its cases.

use crate::bench_case::{BenchSuiteGroup, SuiteBuilder};
use crate::engine_fixture::ENGINE_SUITE;
use crate::{
    suites_engine_edit, suites_engine_edit_structured, suites_engine_native, suites_engine_read,
    suites_engine_sync,
};

/// Returns the lazy suite descriptors for the `tearleads-engine` benchmarks.
#[must_use]
pub(crate) fn engine_suite_groups() -> Vec<BenchSuiteGroup> {
    [
        (
            suites_engine_native::SCHEMA_CASES,
            SuiteBuilder::Fallible(suites_engine_native::push_schema_cases),
        ),
        (
            suites_engine_native::NATIVE_CASES,
            SuiteBuilder::Fallible(suites_engine_native::push_native_cases),
        ),
        (
            suites_engine_edit::EDIT_CASES,
            SuiteBuilder::Infallible(suites_engine_edit::push_edit_cases),
        ),
        (
            suites_engine_edit_structured::STRUCTURED_CASES,
            SuiteBuilder::Infallible(suites_engine_edit_structured::push_structured_cases),
        ),
        (
            suites_engine_read::READ_CASES,
            SuiteBuilder::Fallible(suites_engine_read::push_read_cases),
        ),
        (
            suites_engine_sync::SYNC_CASES,
            SuiteBuilder::Infallible(suites_engine_sync::push_sync_cases),
        ),
    ]
    .into_iter()
    .map(|(cases, builder)| BenchSuiteGroup {
        suite: ENGINE_SUITE,
        cases,
        builder,
    })
    .collect()
}
