//! Native Rust microbenchmark and heap-allocation profiler binary for `@tearleads/core`.

mod alloc_tracker;
mod runner;
mod suites_core;
mod suites_workspace;

use std::io::{self, Write as _};
use std::process::ExitCode;

use crate::alloc_tracker::CountingAllocator;

#[global_allocator]
static GLOBAL_ALLOC: CountingAllocator = CountingAllocator;

fn run_main() -> Result<(), String> {
    let opts = runner::parse_args(std::env::args().skip(1))?;
    let mut cases = Vec::new();
    suites_core::register_core_suites(&mut cases)?;
    suites_workspace::register_workspace_suites(&mut cases)?;
    runner::execute(cases, &opts)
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
