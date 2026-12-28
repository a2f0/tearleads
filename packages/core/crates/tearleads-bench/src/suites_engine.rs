//! The `engine` suite: every group of `engine.*` benchmarks. A group's
//! fixtures are built only when `--filter` selects one of its cases.

use crate::bench_case::{BenchSuiteGroup, SuiteBuilder};
use crate::engine_fixture::ENGINE_SUITE;
use crate::{
    suites_engine_edit, suites_engine_edit_structured, suites_engine_native, suites_engine_read,
    suites_engine_sync, suites_engine_sync_proto,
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
        (
            suites_engine_sync_proto::PROTO_SYNC_CASES,
            SuiteBuilder::Infallible(suites_engine_sync_proto::push_proto_sync_cases),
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

#[cfg(test)]
mod tests {
    use super::*;

    /// The registration test in `main.rs` runs each case once, which is step 0
    /// of a fresh workspace. One whole sample batch and one more iteration
    /// take a case through every later step and past the point where it
    /// rebuilds its workspace or cluster.
    #[test]
    fn writing_cases_run_a_whole_batch_and_survive_the_rebuild() {
        let mut exercised = 0;
        for group in engine_suite_groups() {
            let mut cases = Vec::new();
            group.builder.build(&mut cases).unwrap();
            let rebuilding = cases.iter_mut().filter(|case| {
                case.id.starts_with("engine.edit.")
                    || case.id.starts_with("engine.sync.")
                    || case.id == "engine.schema.migrate-cold"
            });
            for case in rebuilding {
                for _ in 0..=case.iterations {
                    case.run_once().unwrap();
                }
                exercised += 1;
            }
        }
        assert_eq!(exercised, 17, "a writing engine case was added or renamed");
    }
}
