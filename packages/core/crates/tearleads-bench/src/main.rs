//! Native Rust microbenchmark and heap-allocation profiler binary for `@tearleads/core`.

mod alloc_tracker;
mod bench_case;
mod engine_fixture;
mod native_engine;
mod rpc_envelope;
mod runner;
mod suites_calendar;
mod suites_core;
mod suites_engine;
mod suites_engine_edit;
mod suites_engine_edit_structured;
mod suites_engine_native;
mod suites_engine_read;
mod suites_engine_sync;
mod suites_engine_sync_proto;
mod suites_workspace;

use std::io::{self, Write as _};
use std::process::ExitCode;

use crate::alloc_tracker::CountingAllocator;
use crate::bench_case::BenchSuiteGroup;

#[global_allocator]
static GLOBAL_ALLOC: CountingAllocator = CountingAllocator;

fn all_suite_groups() -> Vec<BenchSuiteGroup> {
    let mut groups = suites_core::core_suite_groups();
    groups.extend(suites_workspace::workspace_suite_groups());
    groups.push(suites_calendar::calendar_suite_group());
    groups.extend(suites_engine::engine_suite_groups());
    groups
}

fn run_main() -> Result<(), String> {
    let opts = runner::parse_args(std::env::args().skip(1))?;
    let groups = all_suite_groups();
    runner::execute_groups(&groups, &opts)
}

fn main() -> ExitCode {
    match run_main() {
        Ok(()) => ExitCode::SUCCESS,
        Err(message) => {
            let _ = writeln!(io::stderr().lock(), "tearleads-bench error: {message}");
            ExitCode::FAILURE
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn all_registered_benchmark_cases_match_metadata_and_succeed() {
        let groups = all_suite_groups();
        assert!(!groups.is_empty());
        for group in &groups {
            let mut built = Vec::new();
            group.builder.build(&mut built).unwrap();
            let actual_meta: Vec<(&str, u32)> = built
                .iter()
                .map(|case| (case.id, case.iterations))
                .collect();
            let declared_meta: Vec<(&str, u32)> = group
                .cases
                .iter()
                .map(|meta| (meta.id, meta.iterations))
                .collect();
            assert_eq!(
                actual_meta, declared_meta,
                "suite '{}' static metadata drifted from built cases",
                group.suite
            );
            for case in &mut built {
                assert_eq!(case.suite, group.suite);
                case.run_once().unwrap();
            }
        }
    }
}
