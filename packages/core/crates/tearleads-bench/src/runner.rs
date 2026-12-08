//! Benchmark execution engine, CLI argument parser, and text/JSON reporters.

use std::fmt;
use std::io::{self, Write as _};
use std::time::{Duration, Instant};

use serde_json::{Value, json};

use crate::alloc_tracker::measure_allocations;

/// Static metadata for one benchmark case, usable before constructing fixtures.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) struct BenchCaseMeta {
    /// Stable dotted identifier (e.g. `pqc.ml-dsa-87.sign`).
    pub(crate) id: &'static str,
    /// Iterations executed per timed sample batch.
    pub(crate) iterations: u32,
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

/// One benchmarkable native Rust operation.
pub(crate) struct BenchCase {
    /// Stable dotted identifier (e.g. `pqc.ml-dsa-87.sign`).
    pub(crate) id: &'static str,
    /// Logical suite group (e.g. `pqc`, `hash`, `rpc`, `sqlite`).
    pub(crate) suite: &'static str,
    /// Iterations executed per timed sample batch.
    pub(crate) iterations: u32,
    run: Box<dyn FnMut() -> Result<(), String>>,
}

impl fmt::Debug for BenchCase {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("BenchCase")
            .field("id", &self.id)
            .field("suite", &self.suite)
            .field("iterations", &self.iterations)
            .finish_non_exhaustive()
    }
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
            run: Box::new(run),
        }
    }

    /// Executes one iteration and verifies that the operation succeeded.
    ///
    /// # Errors
    /// Returns a diagnostic message if the benchmarked operation fails.
    pub(crate) fn run_once(&mut self) -> Result<(), String> {
        (self.run)().map_err(|err| format!("{}: {err}", self.id))
    }
}

/// Parsed CLI options for `tearleads-bench`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct CliOptions {
    /// Optional substring filter applied to benchmark IDs and suite names.
    pub(crate) filter: Option<String>,
    /// Number of timed sample batches per operation.
    pub(crate) samples: usize,
    /// Optional continuous-loop duration (ms) for attaching CPU profilers.
    pub(crate) duration_ms: Option<u64>,
    /// Emit machine-readable JSON instead of a Markdown table.
    pub(crate) json: bool,
    /// List matching benchmark IDs without executing them.
    pub(crate) list: bool,
}

impl Default for CliOptions {
    fn default() -> Self {
        Self {
            filter: None,
            samples: 9,
            duration_ms: None,
            json: false,
            list: false,
        }
    }
}

/// Parses command-line arguments (excluding `argv[0]`).
///
/// # Errors
/// Returns an error description for unknown flags, missing values, or invalid numbers.
pub(crate) fn parse_args<I, S>(args: I) -> Result<CliOptions, String>
where
    I: IntoIterator<Item = S>,
    S: AsRef<str>,
{
    let mut opts = CliOptions::default();
    let mut iter = args.into_iter();
    while let Some(raw) = iter.next() {
        let arg = raw.as_ref();
        match arg {
            "--json" => opts.json = true,
            "--list" => opts.list = true,
            "--filter" => {
                let value = iter
                    .next()
                    .ok_or_else(|| "--filter requires a value".to_owned())?;
                opts.filter = Some(value.as_ref().to_owned());
            }
            "--samples" => {
                let value = iter
                    .next()
                    .ok_or_else(|| "--samples requires a value".to_owned())?;
                let parsed = value
                    .as_ref()
                    .parse::<usize>()
                    .map_err(|_| format!("invalid --samples value '{}'", value.as_ref()))?;
                if parsed == 0 {
                    return Err("--samples must be at least 1".to_owned());
                }
                opts.samples = parsed;
            }
            "--duration-ms" => {
                let value = iter
                    .next()
                    .ok_or_else(|| "--duration-ms requires a value".to_owned())?;
                let parsed = value
                    .as_ref()
                    .parse::<u64>()
                    .map_err(|_| format!("invalid --duration-ms value '{}'", value.as_ref()))?;
                if parsed == 0 {
                    return Err("--duration-ms must be at least 1".to_owned());
                }
                opts.duration_ms = Some(parsed);
            }
            other => return Err(format!("unknown argument: {other}")),
        }
    }
    Ok(opts)
}

/// Measured timing and heap-allocation summary for one benchmark case.
#[derive(Debug, Clone)]
pub(crate) struct BenchResult {
    /// Benchmark identifier.
    pub(crate) id: String,
    /// Benchmark suite group.
    pub(crate) suite: String,
    /// Iterations per timed sample batch.
    pub(crate) iterations: u32,
    /// Samples collected.
    pub(crate) samples: usize,
    /// Median nanoseconds per operation.
    pub(crate) median_ns: f64,
    /// 95th-percentile nanoseconds per operation.
    pub(crate) p95_ns: f64,
    /// Minimum nanoseconds per operation.
    pub(crate) min_ns: f64,
    /// Maximum nanoseconds per operation.
    pub(crate) max_ns: f64,
    /// Heap allocations per single operation.
    pub(crate) allocs_per_op: u64,
    /// Reallocations per single operation.
    pub(crate) reallocs_per_op: u64,
    /// Cumulative bytes allocated per single operation.
    pub(crate) alloc_bytes_per_op: u64,
    /// Peak net heap delta observed during one single operation.
    pub(crate) peak_live_bytes: u64,
}

fn percentile(sorted: &[f64], numerator: usize, denominator: usize) -> f64 {
    if sorted.is_empty() {
        return 0.0;
    }
    let idx = sorted.len().saturating_sub(1).saturating_mul(numerator) / denominator.max(1);
    sorted.get(idx).copied().unwrap_or(0.0)
}

fn matches_filter(suite: &str, id: &str, filter: Option<&str>) -> bool {
    filter.is_none_or(|needle| id.contains(needle) || suite.contains(needle))
}

fn measure_case(case: &mut BenchCase, samples: usize) -> Result<BenchResult, String> {
    // Warm up caches and verify the operation succeeds before timing.
    let warmup_iters = case.iterations.min(5);
    for _ in 0..warmup_iters {
        case.run_once()?;
    }

    // Measure heap churn for a single clean operation while timing is off.
    let (alloc, alloc_outcome) = measure_allocations(|| case.run_once());
    alloc_outcome?;

    let mut per_op_ns = Vec::with_capacity(samples);
    for _ in 0..samples {
        let start = Instant::now();
        for _ in 0..case.iterations {
            case.run_once()?;
        }
        let elapsed_ns = start.elapsed().as_nanos();
        #[allow(clippy::cast_precision_loss)]
        let op_ns = (elapsed_ns as f64) / f64::from(case.iterations);
        per_op_ns.push(op_ns);
    }
    per_op_ns.sort_by(f64::total_cmp);

    Ok(BenchResult {
        id: case.id.to_owned(),
        suite: case.suite.to_owned(),
        iterations: case.iterations,
        samples,
        median_ns: percentile(&per_op_ns, 1, 2),
        p95_ns: percentile(&per_op_ns, 95, 100),
        min_ns: per_op_ns.first().copied().unwrap_or(0.0),
        max_ns: per_op_ns.last().copied().unwrap_or(0.0),
        allocs_per_op: alloc.allocs,
        reallocs_per_op: alloc.reallocs,
        alloc_bytes_per_op: alloc.alloc_bytes,
        peak_live_bytes: alloc.peak_live_bytes,
    })
}

fn run_duration_loop(case: &mut BenchCase, duration_ms: u64) -> Result<BenchResult, String> {
    case.run_once()?;
    let (alloc, alloc_outcome) = measure_allocations(|| case.run_once());
    alloc_outcome?;

    let deadline = Instant::now() + Duration::from_millis(duration_ms);
    let start = Instant::now();
    let mut total_iters: u64 = 0;
    while Instant::now() < deadline {
        for _ in 0..case.iterations {
            case.run_once()?;
        }
        total_iters = total_iters.saturating_add(u64::from(case.iterations));
    }
    let elapsed_ns = start.elapsed().as_nanos();
    #[allow(clippy::cast_precision_loss)]
    let avg_ns = if total_iters == 0 {
        0.0
    } else {
        (elapsed_ns as f64) / (total_iters as f64)
    };
    Ok(BenchResult {
        id: case.id.to_owned(),
        suite: case.suite.to_owned(),
        iterations: case.iterations,
        samples: 1,
        median_ns: avg_ns,
        p95_ns: avg_ns,
        min_ns: avg_ns,
        max_ns: avg_ns,
        allocs_per_op: alloc.allocs,
        reallocs_per_op: alloc.reallocs,
        alloc_bytes_per_op: alloc.alloc_bytes,
        peak_live_bytes: alloc.peak_live_bytes,
    })
}

fn format_duration_ns(ns: f64) -> String {
    if ns >= 1_000_000.0 {
        format!("{:.3} ms", ns / 1_000_000.0)
    } else if ns >= 1_000.0 {
        format!("{:.2} us", ns / 1_000.0)
    } else {
        format!("{ns:.1} ns")
    }
}

fn results_to_json(results: &[BenchResult]) -> Value {
    let entries: Vec<Value> = results
        .iter()
        .map(|row| {
            json!({
                "id": row.id,
                "suite": row.suite,
                "iterations": row.iterations,
                "samples": row.samples,
                "medianNs": row.median_ns,
                "medianMs": row.median_ns / 1_000_000.0,
                "p95Ns": row.p95_ns,
                "minNs": row.min_ns,
                "maxNs": row.max_ns,
                "allocsPerOp": row.allocs_per_op,
                "reallocsPerOp": row.reallocs_per_op,
                "allocBytesPerOp": row.alloc_bytes_per_op,
                "peakLiveBytes": row.peak_live_bytes,
            })
        })
        .collect();
    json!({
        "schemaVersion": 1,
        "target": std::env::consts::ARCH,
        "os": std::env::consts::OS,
        "benchmarks": entries,
    })
}

fn write_markdown_report(
    out: &mut impl io::Write,
    results: &[BenchResult],
    opts: &CliOptions,
) -> Result<(), String> {
    let mode_label = match opts.duration_ms {
        Some(duration_ms) => format!("duration={duration_ms} ms"),
        None => format!("samples={}", opts.samples),
    };
    writeln!(
        out,
        "Native Rust Core Benchmarks ({}/{}, {mode_label})",
        std::env::consts::OS,
        std::env::consts::ARCH,
    )
    .map_err(|err| format!("stdout write failed: {err}"))?;
    writeln!(
        out,
        "| Operation | Suite | Median | p95 | Allocs/op | Alloc B/op | Peak Live B |"
    )
    .map_err(|err| format!("stdout write failed: {err}"))?;
    writeln!(out, "| --- | --- | ---: | ---: | ---: | ---: | ---: |")
        .map_err(|err| format!("stdout write failed: {err}"))?;
    for row in results {
        writeln!(
            out,
            "| {} | {} | {} | {} | {} | {} | {} |",
            row.id,
            row.suite,
            format_duration_ns(row.median_ns),
            format_duration_ns(row.p95_ns),
            row.allocs_per_op,
            row.alloc_bytes_per_op,
            row.peak_live_bytes,
        )
        .map_err(|err| format!("stdout write failed: {err}"))?;
    }
    Ok(())
}

/// Executes matching benchmark suites lazily and writes the text or JSON report to stdout.
///
/// # Errors
/// Returns an error if no benchmarks match `--filter`, fixture setup or a
/// benchmark operation fails, or writing to stdout fails.
pub(crate) fn execute_groups(groups: &[BenchSuiteGroup], opts: &CliOptions) -> Result<(), String> {
    let filter = opts.filter.as_deref();
    let matching_meta: Vec<(&'static str, BenchCaseMeta)> = groups
        .iter()
        .flat_map(|group| {
            group
                .cases
                .iter()
                .copied()
                .filter(move |meta| matches_filter(group.suite, meta.id, filter))
                .map(move |meta| (group.suite, meta))
        })
        .collect();
    if matching_meta.is_empty() {
        return Err("no benchmark cases matched the requested --filter".to_owned());
    }

    let mut out = io::stdout().lock();
    if opts.list {
        for (suite, meta) in &matching_meta {
            writeln!(out, "{suite}\t{}\t(iters={})", meta.id, meta.iterations)
                .map_err(|err| format!("stdout write failed: {err}"))?;
        }
        return Ok(());
    }

    let mut cases = Vec::new();
    for group in groups {
        let group_matches = group
            .cases
            .iter()
            .any(|meta| matches_filter(group.suite, meta.id, filter));
        if group_matches {
            group.builder.build(&mut cases)?;
        }
    }
    cases.retain(|case| matches_filter(case.suite, case.id, filter));

    let mut results = Vec::with_capacity(cases.len());
    for case in &mut cases {
        let result = match opts.duration_ms {
            Some(duration_ms) => run_duration_loop(case, duration_ms)?,
            None => measure_case(case, opts.samples)?,
        };
        results.push(result);
    }

    if opts.json {
        let payload = serde_json::to_string_pretty(&results_to_json(&results))
            .map_err(|err| format!("json serialization failed: {err}"))?;
        writeln!(out, "{payload}").map_err(|err| format!("stdout write failed: {err}"))?;
        return Ok(());
    }

    write_markdown_report(&mut out, &results, opts)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_cli_flags_and_rejects_invalid_input() {
        let opts = parse_args(["--filter", "pqc", "--samples", "5", "--json"]).unwrap();
        assert_eq!(opts.filter.as_deref(), Some("pqc"));
        assert_eq!(opts.samples, 5);
        assert!(opts.json);
        assert!(!opts.list);

        assert!(parse_args(["--samples", "0"]).is_err());
        assert!(parse_args(["--duration-ms", "0"]).is_err());
        assert!(parse_args(["--bogus"]).is_err());
    }

    #[test]
    fn markdown_header_reports_duration_in_duration_mode() {
        let mut buf = Vec::new();
        let opts = CliOptions {
            duration_ms: Some(2500),
            ..CliOptions::default()
        };
        write_markdown_report(&mut buf, &[], &opts).unwrap();
        let rendered = String::from_utf8(buf).unwrap();
        assert!(rendered.contains("duration=2500 ms"));
        assert!(!rendered.contains("samples="));
    }
}
