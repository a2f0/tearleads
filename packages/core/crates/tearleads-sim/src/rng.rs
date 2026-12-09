//! Seeded deterministic PRNG (`SplitMix64`), skewed per-device clocks,
//! ISO-8601 UTC formatting, and RAII temporary SQLite directories.

use std::fs;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::sync::atomic::{AtomicU64, Ordering};

use tearleads_client::ports::{ClockPort, PortError, RngPort};

use crate::error::SimError;

/// Deterministic `SplitMix64` PRNG implementing [`RngPort`] for reproducible runs.
#[derive(Debug, Clone)]
pub struct SimRng {
    state: u64,
}

impl SimRng {
    /// Creates a deterministic PRNG initialized from `seed`.
    #[must_use]
    pub const fn new(seed: u64) -> Self {
        Self { state: seed }
    }

    /// Derives an independent child PRNG stream from this generator.
    #[must_use]
    pub fn fork(&mut self) -> Self {
        Self::new(self.next_u64())
    }

    /// Generates the next 64-bit pseudorandom word.
    pub fn next_u64(&mut self) -> u64 {
        self.state = self.state.wrapping_add(0x9e37_79b9_7f4a_7c15);
        let mut z = self.state;
        z = (z ^ (z >> 30)).wrapping_mul(0xbf58_476d_1ce4_e5b9);
        z = (z ^ (z >> 27)).wrapping_mul(0x94d0_49bb_1331_11eb);
        z ^ (z >> 31)
    }

    /// Generates a uniform integer in `0..bound` (or `0` if `bound == 0`).
    pub fn gen_range(&mut self, bound: usize) -> usize {
        if bound == 0 {
            return 0;
        }
        let b = u64::try_from(bound).unwrap_or(u64::MAX);
        usize::try_from(self.next_u64() % b).unwrap_or(0)
    }

    /// Returns `true` with probability `num / den` (`den > 0`).
    pub fn chance(&mut self, num: u32, den: u32) -> bool {
        if num == 0 || den == 0 {
            return false;
        }
        (self.next_u64() % u64::from(den)) < u64::from(num)
    }
}

impl RngPort for SimRng {
    fn fill_bytes(&mut self, dest: &mut [u8]) -> Result<(), PortError> {
        let mut idx = 0_usize;
        while idx < dest.len() {
            let word = self.next_u64().to_le_bytes();
            let remain = dest.len().saturating_sub(idx);
            let take = remain.min(word.len());
            if let (Some(dst), Some(src)) = (dest.get_mut(idx..idx + take), word.get(..take)) {
                dst.copy_from_slice(src);
            }
            idx += take;
        }
        Ok(())
    }
}

/// Shared cluster wall clock plus an optional signed per-device skew in milliseconds.
#[derive(Debug, Clone)]
pub struct SimClock {
    cluster_now_ms: Arc<AtomicU64>,
    skew_ms: i64,
}

impl SimClock {
    /// Creates a cluster-aligned clock starting at `initial_ms`.
    #[must_use]
    pub fn new_root(initial_ms: u64) -> Self {
        Self {
            cluster_now_ms: Arc::new(AtomicU64::new(initial_ms)),
            skew_ms: 0,
        }
    }

    /// Derives a device clock sharing the cluster base with signed `skew_ms`.
    #[must_use]
    pub fn with_skew(&self, skew_ms: i64) -> Self {
        Self {
            cluster_now_ms: Arc::clone(&self.cluster_now_ms),
            skew_ms,
        }
    }

    /// Advances the shared cluster clock by `delta_ms`.
    pub fn advance(&self, delta_ms: u64) {
        self.cluster_now_ms.fetch_add(delta_ms, Ordering::SeqCst);
    }

    /// Returns the unskewed cluster epoch milliseconds.
    #[must_use]
    pub fn cluster_ms(&self) -> u64 {
        self.cluster_now_ms.load(Ordering::SeqCst)
    }

    /// Returns this clock's canonical `.000Z` ISO-8601 UTC string.
    #[must_use]
    pub fn now_iso(&self) -> String {
        format_utc_iso_ms(self.now_ms())
    }
}

impl ClockPort for SimClock {
    fn now_ms(&self) -> u64 {
        let base = self.cluster_now_ms.load(Ordering::SeqCst);
        if self.skew_ms >= 0 {
            base.saturating_add(self.skew_ms.unsigned_abs())
        } else {
            base.saturating_sub(self.skew_ms.unsigned_abs())
        }
    }
}

/// Formats Unix epoch milliseconds as canonical `YYYY-MM-DDTHH:mm:ss.sssZ`.
#[must_use]
pub fn format_utc_iso_ms(epoch_ms: u64) -> String {
    let total_secs = i64::try_from(epoch_ms / 1_000).unwrap_or(0);
    let ms = epoch_ms % 1_000;
    let days = total_secs.div_euclid(86_400);
    let secs_of_day = total_secs.rem_euclid(86_400);
    let hour = secs_of_day / 3_600;
    let minute = (secs_of_day % 3_600) / 60;
    let second = secs_of_day % 60;
    let (year, month, day) = civil_from_days(days);
    format!("{year:04}-{month:02}-{day:02}T{hour:02}:{minute:02}:{second:02}.{ms:03}Z")
}

/// Howard Hinnant's civil-from-days algorithm (`1970-01-01` = day `0`).
fn civil_from_days(days_since_epoch: i64) -> (i64, u32, u32) {
    let z = days_since_epoch + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = u64::try_from(z - era * 146_097).unwrap_or(0);
    let yoe = (doe - doe / 1_460 + doe / 36_524 - doe / 146_096) / 365;
    let y = i64::try_from(yoe).unwrap_or(0) + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = if m <= 2 { y + 1 } else { y };
    let month = u32::try_from(m).unwrap_or(1);
    let day = u32::try_from(d).unwrap_or(1);
    (year, month, day)
}

static SIM_DIR_SEQ: AtomicU64 = AtomicU64::new(0);

/// Self-cleaning temporary directory holding encrypted SQLite files for one simulation.
#[derive(Debug)]
pub struct TempSimDir(PathBuf);

impl TempSimDir {
    /// Allocates a unique temporary directory removed on [`Drop`].
    ///
    /// # Errors
    /// Returns [`SimError::Io`] if directory creation fails.
    pub fn new(prefix: &str, seed: u64) -> Result<Self, SimError> {
        let seq = SIM_DIR_SEQ.fetch_add(1, Ordering::Relaxed);
        let dir = std::env::temp_dir().join(format!(
            "tearleads-sim-{prefix}-{}-{seed:016x}-{seq}",
            std::process::id()
        ));
        fs::create_dir_all(&dir)?;
        Ok(Self(dir))
    }

    /// Root path of this temporary simulation directory.
    #[must_use]
    pub fn path(&self) -> &Path {
        &self.0
    }
}

impl Drop for TempSimDir {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}
