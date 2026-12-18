//! Benchmark case, suite-group, and per-iteration phase types shared by every suite.

use std::fmt;
use std::time::Instant;

use crate::alloc_tracker::{AllocationStats, measure_allocations};

/// Static metadata for one benchmark case, usable before constructing fixtures.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) struct BenchCaseMeta {
    /// Stable dotted identifier (e.g. `pqc.ml-dsa-87.sign`).
    pub(crate) id: &'static str,
    /// Iterations executed per timed sample batch.
    pub(crate) iterations: u32,
}

/// Declares one case's static metadata.
pub(crate) const fn meta(id: &'static str, iterations: u32) -> BenchCaseMeta {
    BenchCaseMeta { id, iterations }
}

/// Fixture builder for a suite group.
pub(crate) enum SuiteBuilder {
    /// Suite setup that cannot fail.
    Infallible(fn(&mut Vec<BenchCase>)),
    /// Suite setup that may fail while preparing fixtures.
    Fallible(fn(&mut Vec<BenchCase>) -> Result<(), String>),
}

impl SuiteBuilder {
    /// Runs the suite's fixture builder and appends its cases to `cases`.
    ///
    /// # Errors
    /// Propagates any fixture initialization failure for fallible suites.
    pub(crate) fn build(&self, cases: &mut Vec<BenchCase>) -> Result<(), String> {
        match self {
            Self::Infallible(builder) => {
                builder(cases);
                Ok(())
            }
            Self::Fallible(builder) => builder(cases),
        }
    }
}

/// A lazy suite group whose fixtures are constructed only when a case matches `--filter`.
pub(crate) struct BenchSuiteGroup {
    /// Logical suite group (e.g. `pqc`, `hash`, `rpc`, `sqlite`).
    pub(crate) suite: &'static str,
    /// Static list of cases produced by `builder`.
    pub(crate) cases: &'static [BenchCaseMeta],
    /// Fixture builder for this suite.
    pub(crate) builder: SuiteBuilder,
}

impl fmt::Debug for BenchSuiteGroup {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("BenchSuiteGroup")
            .field("suite", &self.suite)
            .field("cases", &self.cases)
            .finish_non_exhaustive()
    }
}

/// A benchmark whose every iteration has untimed setup and result checking.
///
/// Used where one operation consumes state that has to be rebuilt per
/// iteration (a fresh database to migrate, a queued edit to upload), or where
/// checking the result would otherwise be billed to the operation.
pub(crate) trait PhasedOp {
    /// Untimed per-iteration setup.
    ///
    /// # Errors
    /// Returns a diagnostic message if the fixture cannot be prepared.
    fn prepare(&mut self) -> Result<(), String>;

    /// The timed and allocation-tracked operation.
    ///
    /// # Errors
    /// Returns a diagnostic message if the benchmarked operation fails.
    fn run(&mut self) -> Result<(), String>;

    /// Untimed per-iteration check that `run` produced the expected result.
    ///
    /// # Errors
    /// Returns a diagnostic message if the result is not the expected one.
    fn verify(&mut self) -> Result<(), String>;
}

enum BenchBody {
    /// One closure, timed as a whole batch.
    Simple(Box<dyn FnMut() -> Result<(), String>>),
    /// Untimed `prepare` and `verify` around a `run` timed per iteration.
    Phased(Box<dyn PhasedOp>),
}

impl fmt::Debug for BenchBody {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(match self {
            Self::Simple(_) => "Simple",
            Self::Phased(_) => "Phased",
        })
    }
}

/// One benchmarkable native Rust operation.
#[derive(Debug)]
pub(crate) struct BenchCase {
    /// Stable dotted identifier (e.g. `pqc.ml-dsa-87.sign`).
    pub(crate) id: &'static str,
    /// Logical suite group (e.g. `pqc`, `hash`, `rpc`, `sqlite`).
    pub(crate) suite: &'static str,
    /// Iterations executed per timed sample batch.
    pub(crate) iterations: u32,
    body: BenchBody,
}

impl BenchCase {
    /// Creates a new benchmark case with a deterministic iteration count.
    #[must_use]
    pub(crate) fn new<F: FnMut() -> Result<(), String> + 'static>(
        id: &'static str,
        suite: &'static str,
        iterations: u32,
        run: F,
    ) -> Self {
        Self {
            id,
            suite,
            iterations: iterations.max(1),
            body: BenchBody::Simple(Box::new(run)),
        }
    }

    /// Creates a benchmark case whose iterations have untimed phases.
    #[must_use]
    pub(crate) fn phased<P: PhasedOp + 'static>(
        id: &'static str,
        suite: &'static str,
        iterations: u32,
        op: P,
    ) -> Self {
        Self {
            id,
            suite,
            iterations: iterations.max(1),
            body: BenchBody::Phased(Box::new(op)),
        }
    }

    fn label(&self, err: &str) -> String {
        format!("{}: {err}", self.id)
    }

    /// Executes one iteration and verifies that the operation succeeded.
    ///
    /// # Errors
    /// Returns a diagnostic message if the benchmarked operation fails.
    pub(crate) fn run_once(&mut self) -> Result<(), String> {
        let outcome = match &mut self.body {
            BenchBody::Simple(run) => run(),
            BenchBody::Phased(op) => op
                .prepare()
                .and_then(|()| op.run())
                .and_then(|()| op.verify()),
        };
        outcome.map_err(|err| self.label(&err))
    }

    /// Executes one iteration with heap tracking on for the operation only.
    ///
    /// # Errors
    /// Returns a diagnostic message if the benchmarked operation fails.
    pub(crate) fn run_once_counting_allocations(&mut self) -> Result<AllocationStats, String> {
        let outcome = match &mut self.body {
            BenchBody::Simple(run) => {
                let (stats, outcome) = measure_allocations(run);
                outcome.map(|()| stats)
            }
            BenchBody::Phased(op) => op.prepare().and_then(|()| {
                let (stats, outcome) = measure_allocations(|| op.run());
                outcome.and_then(|()| op.verify()).map(|()| stats)
            }),
        };
        outcome.map_err(|err| self.label(&err))
    }

    /// Executes one batch of `iterations` iterations and returns the
    /// nanoseconds spent in the operation itself.
    ///
    /// A closure case is timed as one batch, so a nanosecond-scale operation
    /// pays for no clock reads. A phased case is timed per iteration, so its
    /// `prepare` and `verify` phases stay outside the measurement.
    ///
    /// # Errors
    /// Returns a diagnostic message if the benchmarked operation fails.
    pub(crate) fn run_batch_timed(&mut self) -> Result<u128, String> {
        let iterations = self.iterations;
        let outcome = match &mut self.body {
            BenchBody::Simple(run) => {
                let start = Instant::now();
                (0..iterations)
                    .try_for_each(|_| run())
                    .map(|()| start.elapsed().as_nanos())
            }
            BenchBody::Phased(op) => (0..iterations).try_fold(0_u128, |total, _| {
                op.prepare()?;
                let start = Instant::now();
                op.run()?;
                let elapsed = start.elapsed().as_nanos();
                op.verify()?;
                Ok(total.saturating_add(elapsed))
            }),
        };
        outcome.map_err(|err| self.label(&err))
    }
}

#[cfg(test)]
mod tests {
    use std::cell::Cell;
    use std::rc::Rc;
    use std::time::Duration;

    use super::*;

    /// Counts phase calls, and sleeps and allocates outside `run`, so a
    /// measurement that includes `prepare` or `verify` fails the assertions.
    struct SleepyPhases {
        calls: Rc<Cell<(u32, u32, u32)>>,
        scratch: Vec<u8>,
    }

    impl PhasedOp for SleepyPhases {
        fn prepare(&mut self) -> Result<(), String> {
            let (prepared, ran, verified) = self.calls.get();
            self.calls.set((prepared + 1, ran, verified));
            self.scratch = vec![7_u8; 4096];
            std::thread::sleep(Duration::from_millis(20));
            Ok(())
        }

        fn run(&mut self) -> Result<(), String> {
            let (prepared, ran, verified) = self.calls.get();
            if prepared != ran + 1 || ran != verified {
                return Err(format!(
                    "run out of order: {prepared}/{ran}/{verified} prepared/run/verified"
                ));
            }
            self.calls.set((prepared, ran + 1, verified));
            Ok(())
        }

        fn verify(&mut self) -> Result<(), String> {
            let (prepared, ran, verified) = self.calls.get();
            self.calls.set((prepared, ran, verified + 1));
            self.scratch = vec![9_u8; 8192];
            std::thread::sleep(Duration::from_millis(20));
            Ok(())
        }
    }

    #[test]
    fn phased_case_times_and_counts_only_the_run_phase() {
        let calls = Rc::new(Cell::new((0, 0, 0)));
        let mut case = BenchCase::phased(
            "test.phased",
            "test",
            3,
            SleepyPhases {
                calls: Rc::clone(&calls),
                scratch: Vec::new(),
            },
        );

        case.run_once().unwrap();
        assert_eq!(calls.get(), (1, 1, 1));

        let elapsed_ns = case.run_batch_timed().unwrap();
        assert_eq!(calls.get(), (4, 4, 4));
        // Six 20 ms sleeps ran around three empty `run` calls.
        assert!(
            elapsed_ns < Duration::from_millis(20).as_nanos(),
            "untimed phases leaked into the measurement: {elapsed_ns} ns"
        );

        let stats = case.run_once_counting_allocations().unwrap();
        assert_eq!(calls.get(), (5, 5, 5));
        assert_eq!(stats.allocs, 0, "prepare/verify allocations were counted");
    }

    #[test]
    fn failing_phase_is_reported_with_the_case_id() {
        struct FailsToVerify;
        impl PhasedOp for FailsToVerify {
            fn prepare(&mut self) -> Result<(), String> {
                Ok(())
            }
            fn run(&mut self) -> Result<(), String> {
                Ok(())
            }
            fn verify(&mut self) -> Result<(), String> {
                Err("wrong result".to_owned())
            }
        }
        let mut case = BenchCase::phased("test.fails", "test", 2, FailsToVerify);
        assert_eq!(case.run_once().unwrap_err(), "test.fails: wrong result");
        assert_eq!(
            case.run_batch_timed().unwrap_err(),
            "test.fails: wrong result"
        );
        assert_eq!(
            case.run_once_counting_allocations().unwrap_err(),
            "test.fails: wrong result"
        );
    }
}
