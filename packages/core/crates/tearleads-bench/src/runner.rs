//! Benchmark execution engine, CLI argument parser, and text/JSON reporters.

use std::io::{self, Write as _};
use std::time::{Duration, Instant};

use serde_json::{Value, json};

use crate::alloc_tracker::AllocationStats;
use crate::bench_case::{BenchCase, BenchCaseMeta, BenchSuiteGroup};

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

/// Parses the value following `flag` as a number of at least 1.
fn positive_value<T, S>(flag: &str, value: Option<S>) -> Result<T, String>
where
    T: std::str::FromStr + Default + PartialEq,
    S: AsRef<str>,
{
    let value = value.ok_or_else(|| format!("{flag} requires a value"))?;
    let parsed = value
        .as_ref()
        .parse::<T>()
        .map_err(|_| format!("invalid {flag} value '{}'", value.as_ref()))?;
    if parsed == T::default() {
        return Err(format!("{flag} must be at least 1"));
    }
    Ok(parsed)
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
            "--samples" => opts.samples = positive_value(arg, iter.next())?,
            "--duration-ms" => opts.duration_ms = Some(positive_value(arg, iter.next())?),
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

/// Warms caches up and checks the operation succeeds, then measures the heap
/// churn of one operation while timing is off.
///
/// Both run modes warm up the same number of iterations, so a case whose
/// allocations depend on how much it has already written reports the same
/// `Allocs/op` and `Peak Live B` under `--samples` and `--duration-ms`.
fn warm_up_and_count_allocations(case: &mut BenchCase) -> Result<AllocationStats, String> {
    for _ in 0..case.iterations.min(5) {
        case.run_once()?;
    }
    case.run_once_counting_allocations()
}

fn measure_case(case: &mut BenchCase, samples: usize) -> Result<BenchResult, String> {
    let alloc = warm_up_and_count_allocations(case)?;

    let mut per_op_ns = Vec::with_capacity(samples);
    for _ in 0..samples {
        let elapsed_ns = case.run_batch_timed()?;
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
    let alloc = warm_up_and_count_allocations(case)?;

    let deadline = Instant::now() + Duration::from_millis(duration_ms);
    let mut elapsed_ns: u128 = 0;
    let mut total_iters: u64 = 0;
    while Instant::now() < deadline {
        elapsed_ns = elapsed_ns.saturating_add(case.run_batch_timed()?);
        total_iters = total_iters.saturating_add(u64::from(case.iterations));
    }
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
    use std::hint::black_box;

    use super::*;
    use crate::bench_case::PhasedOp;

    /// Allocates one more buffer on every call, like a case whose cost grows
    /// with the history it has written.
    struct Growing(usize);

    impl PhasedOp for Growing {
        fn prepare(&mut self) -> Result<(), String> {
            Ok(())
        }

        fn run(&mut self) -> Result<(), String> {
            self.0 += 1;
            let buffers: Vec<Vec<u8>> = (0..self.0).map(|_| vec![0_u8; 16]).collect();
            black_box(buffers);
            Ok(())
        }

        fn verify(&mut self) -> Result<(), String> {
            Ok(())
        }
    }

    #[test]
    fn both_run_modes_count_allocations_at_the_same_iteration() {
        let growing = || BenchCase::phased("test.growing", "test", 8, Growing(0));
        let sampled = measure_case(&mut growing(), 1).unwrap();
        let looped = run_duration_loop(&mut growing(), 1).unwrap();
        // The sixth call: six buffers and the vector holding them.
        assert_eq!(sampled.allocs_per_op, 7);
        assert_eq!(looped.allocs_per_op, sampled.allocs_per_op);
        assert_eq!(looped.peak_live_bytes, sampled.peak_live_bytes);
    }

    #[test]
    fn parses_cli_flags_and_rejects_invalid_input() {
        let opts = parse_args(["--filter", "pqc", "--samples", "5", "--json"]).unwrap();
        assert_eq!(opts.filter.as_deref(), Some("pqc"));
        assert_eq!(opts.samples, 5);
        assert!(opts.json);
        assert!(!opts.list);

        assert_eq!(
            parse_args(["--duration-ms", "2500"]).unwrap().duration_ms,
            Some(2500)
        );

        let rejected = |args: &[&str]| parse_args(args).unwrap_err();
        assert_eq!(
            rejected(&["--samples", "0"]),
            "--samples must be at least 1"
        );
        assert_eq!(rejected(&["--samples", "x"]), "invalid --samples value 'x'");
        assert_eq!(rejected(&["--samples"]), "--samples requires a value");
        assert_eq!(
            rejected(&["--duration-ms", "0"]),
            "--duration-ms must be at least 1"
        );
        assert_eq!(
            rejected(&["--duration-ms", "-1"]),
            "invalid --duration-ms value '-1'"
        );
        assert_eq!(
            rejected(&["--duration-ms"]),
            "--duration-ms requires a value"
        );
        assert_eq!(rejected(&["--bogus"]), "unknown argument: --bogus");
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
