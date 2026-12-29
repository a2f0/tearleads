//! Bounded ordered `unwitnessed_checkpoints` queue (cap 64 with conservative
//! `(s_b, t_a)` coalescing) and dual-timer freshness evaluation (`15m` normal,
//! `24h` fail-closed ceiling).

use super::json_read::{expect_exact_object, read_non_negative_u64};
use super::leaf::MAX_TRANSPARENCY_SAFE_INT;
use super::leaf_validate::safe_u64_to_f64;
use crate::canonical::parse_canonical_json_within;
use crate::keying::limits::MAX_KEYING_ARTIFACT_VALUES;
use crate::keying::{Draft, KeyingResult, KeyingVerificationCode, canonical_text, refuse};

/// Maximum forward clock skew tolerated on witness cosignature timestamps (5m).
pub const MAX_CLOCK_SKEW_SECONDS: u64 = 5 * 60;

/// Normal verified freshness window for witness lag (15m).
pub const MAX_WITNESS_LAG_SECONDS: u64 = 15 * 60;

/// Hard fail-closed ceiling for witness lag on online key-seeding reads (24h).
pub const MAX_CHECKPOINT_AGE_SECONDS: u64 = 24 * 60 * 60;

/// Maximum persisted entries in [`UnwitnessedCheckpointQueue`] per `logId`.
pub const MAX_UNWITNESSED_QUEUE_LEN: usize = 64;

/// One entry in the bounded per-`logId` unwitnessed checkpoint queue.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct UnwitnessedCheckpointEntry {
    /// Unwitnessed `currentCheckpoint.treeSize` strictly greater than the
    /// latest witnessed size at observation time.
    pub tree_size: u64,
    /// Earliest local Unix timestamp (seconds) when this size (or a coalesced
    /// smaller unwitnessed size) was first seen.
    pub first_seen_unix_seconds: u64,
}

/// Bounded ordered per-`logId` queue (cap 64) tracking unwitnessed suffixes so
/// quiet-log re-cosigning can never mask an unwitnessed tail past
/// `MAX_CHECKPOINT_AGE_SECONDS`.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct UnwitnessedCheckpointQueue {
    entries: Vec<UnwitnessedCheckpointEntry>,
}

impl UnwitnessedCheckpointQueue {
    /// Creates an empty queue.
    #[must_use]
    pub const fn new() -> Self {
        Self {
            entries: Vec::new(),
        }
    }

    /// Reconstructs a queue from persisted entries, validating strict ascending
    /// `tree_size` order and cap `<= MAX_UNWITNESSED_QUEUE_LEN`.
    ///
    /// # Errors
    ///
    /// Refuses with `invalid_shape` if entries exceed the cap or are not
    /// strictly ascending in `tree_size`.
    pub fn from_entries(entries: Vec<UnwitnessedCheckpointEntry>) -> KeyingResult<Self> {
        if entries.len() > MAX_UNWITNESSED_QUEUE_LEN {
            return refuse(
                KeyingVerificationCode::InvalidShape,
                "unwitnessed checkpoint queue exceeds maximum length of 64",
            );
        }
        for pair in entries.windows(2) {
            if let [prev, next] = pair
                && prev.tree_size >= next.tree_size
            {
                return refuse(
                    KeyingVerificationCode::InvalidShape,
                    "unwitnessed checkpoint queue entries must be strictly ordered by treeSize",
                );
            }
        }
        Ok(Self { entries })
    }

    /// Ordered entries (`tree_size` strictly increasing).
    #[must_use]
    pub fn entries(&self) -> &[UnwitnessedCheckpointEntry] {
        &self.entries
    }

    /// Strictly parses a canonical JSON `unwitnessed_checkpoints` array
    /// (`[{"firstSeenUnixSeconds":...,"treeSize":...}, ...]`).
    ///
    /// # Errors
    ///
    /// Refuses with `invalid_shape` if the JSON is non-canonical, exceeds 64
    /// entries, contains malformed objects/integers, or is not strictly ascending
    /// in `tree_size`.
    pub fn from_canonical_json(json: &str) -> KeyingResult<Self> {
        const ENTRY_LABEL: &str = "unwitnessed checkpoint entry";
        const ENTRY_KEYS: [&str; 2] = ["firstSeenUnixSeconds", "treeSize"];
        let parsed = parse_canonical_json_within(json, MAX_KEYING_ARTIFACT_VALUES)?;
        if parsed.to_canonical_string() != json {
            return refuse(
                KeyingVerificationCode::InvalidShape,
                "unwitnessed checkpoint queue JSON must be canonical",
            );
        }
        let Some(items) = parsed.as_array() else {
            return refuse(
                KeyingVerificationCode::InvalidShape,
                "unwitnessed checkpoint queue must be a JSON array",
            );
        };
        if items.len() > MAX_UNWITNESSED_QUEUE_LEN {
            return refuse(
                KeyingVerificationCode::InvalidShape,
                "unwitnessed checkpoint queue exceeds maximum length of 64",
            );
        }
        let mut entries = Vec::with_capacity(items.len());
        for item in items {
            let obj = expect_exact_object(item, &ENTRY_KEYS, ENTRY_LABEL)?;
            let first_seen_unix_seconds =
                read_non_negative_u64(obj, "firstSeenUnixSeconds", ENTRY_LABEL)?;
            let tree_size = read_non_negative_u64(obj, "treeSize", ENTRY_LABEL)?;
            entries.push(UnwitnessedCheckpointEntry {
                tree_size,
                first_seen_unix_seconds,
            });
        }
        Self::from_entries(entries)
    }

    /// Serializes this queue as canonical JSON.
    ///
    /// # Errors
    ///
    /// Refuses with `invalid_shape` if the queue exceeds 64 entries or any
    /// integer exceeds `MAX_TRANSPARENCY_SAFE_INT`.
    pub fn to_canonical_json(&self) -> KeyingResult<String> {
        if self.entries.len() > MAX_UNWITNESSED_QUEUE_LEN {
            return refuse(
                KeyingVerificationCode::InvalidShape,
                "unwitnessed checkpoint queue exceeds maximum length of 64",
            );
        }
        let mut items = Vec::with_capacity(self.entries.len());
        for entry in &self.entries {
            if entry.tree_size > MAX_TRANSPARENCY_SAFE_INT
                || entry.first_seen_unix_seconds > MAX_TRANSPARENCY_SAFE_INT
            {
                return refuse(
                    KeyingVerificationCode::InvalidShape,
                    "unwitnessed checkpoint entry exceeds safe integer bound",
                );
            }
            items.push(Draft::object([
                (
                    "firstSeenUnixSeconds",
                    safe_u64_to_f64(entry.first_seen_unix_seconds).into(),
                ),
                ("treeSize", safe_u64_to_f64(entry.tree_size).into()),
            ]));
        }
        canonical_text(Draft::Array(items))
    }

    /// Drops all entries whose `tree_size <= witnessed_tree_size`.
    pub fn prune_witnessed(&mut self, witnessed_tree_size: u64) {
        self.entries
            .retain(|entry| entry.tree_size > witnessed_tree_size);
    }

    /// Updates the queue for `(current_tree_size, witnessed_tree_size)` at
    /// `now_unix_seconds`, pruning witnessed entries and conservatively
    /// coalescing `(s_a, t_a) + (s_b, t_b) -> (s_b, min(t_a, t_b))` whenever the
    /// queue exceeds 64 entries.
    pub fn record(
        &mut self,
        current_tree_size: u64,
        witnessed_tree_size: u64,
        now_unix_seconds: u64,
    ) {
        self.prune_witnessed(witnessed_tree_size);
        if current_tree_size <= witnessed_tree_size {
            return;
        }
        match self
            .entries
            .binary_search_by_key(&current_tree_size, |e| e.tree_size)
        {
            Ok(idx) => {
                if let Some(existing) = self.entries.get_mut(idx) {
                    existing.first_seen_unix_seconds =
                        existing.first_seen_unix_seconds.min(now_unix_seconds);
                }
            }
            Err(insert_idx) => {
                self.entries.insert(
                    insert_idx,
                    UnwitnessedCheckpointEntry {
                        tree_size: current_tree_size,
                        first_seen_unix_seconds: now_unix_seconds,
                    },
                );
            }
        }
        while self.entries.len() > MAX_UNWITNESSED_QUEUE_LEN {
            self.coalesce_smallest_gap();
        }
    }

    /// Age (in seconds) of the oldest remaining unwitnessed entry, if any.
    #[must_use]
    pub fn oldest_age_seconds(&self, now_unix_seconds: u64) -> Option<u64> {
        self.entries
            .iter()
            .map(|e| e.first_seen_unix_seconds)
            .min()
            .map(|oldest| now_unix_seconds.saturating_sub(oldest))
    }

    fn coalesce_smallest_gap(&mut self) {
        if self.entries.len() < 2 {
            return;
        }
        let mut best_idx = 0usize;
        let mut best_gap = u64::MAX;
        for (idx, pair) in self.entries.windows(2).enumerate() {
            if let [a, b] = pair {
                let gap = a
                    .first_seen_unix_seconds
                    .abs_diff(b.first_seen_unix_seconds);
                if gap < best_gap {
                    best_gap = gap;
                    best_idx = idx;
                }
            }
        }
        if let (Some(a), Some(b)) = (
            self.entries.get(best_idx).copied(),
            self.entries.get(best_idx + 1).copied(),
        ) {
            // Conservative coalescing: keep larger size `s_b` and earlier
            // timestamp `min(t_a, t_b)` so freshness bounds never relax.
            let merged = UnwitnessedCheckpointEntry {
                tree_size: b.tree_size,
                first_seen_unix_seconds: a.first_seen_unix_seconds.min(b.first_seen_unix_seconds),
            };
            if let Some(slot) = self.entries.get_mut(best_idx + 1) {
                *slot = merged;
            }
            self.entries.remove(best_idx);
        }
    }
}

/// Closed freshness state combining the quorum cosignature timer and the
/// oldest unwitnessed suffix timer.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TransparencyFreshnessStatus {
    /// Effective witness lag is within `MAX_WITNESS_LAG_SECONDS` (15m).
    Fresh {
        /// `max(quorum_age_seconds, unwitnessed_age_seconds.unwrap_or(0))`.
        effective_lag_seconds: u64,
        /// Age of the `M`-th freshest distinct witness cosignature.
        quorum_age_seconds: u64,
        /// Age of the oldest queued unwitnessed checkpoint, if any.
        unwitnessed_age_seconds: Option<u64>,
    },
    /// Effective lag is in `(15m, 24h]`: reads/writes proceed with a degraded
    /// freshness warning.
    Degraded {
        /// `max(quorum_age_seconds, unwitnessed_age_seconds.unwrap_or(0))`.
        effective_lag_seconds: u64,
        /// Age of the `M`-th freshest distinct witness cosignature.
        quorum_age_seconds: u64,
        /// Age of the oldest queued unwitnessed checkpoint, if any.
        unwitnessed_age_seconds: Option<u64>,
    },
    /// Effective lag exceeds `MAX_CHECKPOINT_AGE_SECONDS` (24h): online
    /// key-seeding reads must fail closed (offline reads continue against local
    /// pins).
    Expired {
        /// `max(quorum_age_seconds, unwitnessed_age_seconds.unwrap_or(0))`.
        effective_lag_seconds: u64,
        /// Age of the `M`-th freshest distinct witness cosignature.
        quorum_age_seconds: u64,
        /// Age of the oldest queued unwitnessed checkpoint, if any.
        unwitnessed_age_seconds: Option<u64>,
    },
}

impl TransparencyFreshnessStatus {
    /// Whether online key-seeding reads are permitted under this freshness
    /// state.
    #[must_use]
    pub const fn allows_online_reads(self) -> bool {
        !matches!(self, Self::Expired { .. })
    }

    /// Effective witness lag in seconds across both timers.
    #[must_use]
    pub const fn effective_lag_seconds(self) -> u64 {
        match self {
            Self::Fresh {
                effective_lag_seconds,
                ..
            }
            | Self::Degraded {
                effective_lag_seconds,
                ..
            }
            | Self::Expired {
                effective_lag_seconds,
                ..
            } => effective_lag_seconds,
        }
    }
}

/// Evaluates the dual freshness timers against `MAX_WITNESS_LAG_SECONDS` (15m)
/// and `MAX_CHECKPOINT_AGE_SECONDS` (24h).
#[must_use]
pub fn evaluate_transparency_freshness(
    quorum_age_seconds: u64,
    unwitnessed_queue: &UnwitnessedCheckpointQueue,
    now_unix_seconds: u64,
) -> TransparencyFreshnessStatus {
    let unwitnessed_age_seconds = unwitnessed_queue.oldest_age_seconds(now_unix_seconds);
    let effective_lag_seconds = quorum_age_seconds.max(unwitnessed_age_seconds.unwrap_or(0));
    if effective_lag_seconds <= MAX_WITNESS_LAG_SECONDS {
        TransparencyFreshnessStatus::Fresh {
            effective_lag_seconds,
            quorum_age_seconds,
            unwitnessed_age_seconds,
        }
    } else if effective_lag_seconds <= MAX_CHECKPOINT_AGE_SECONDS {
        TransparencyFreshnessStatus::Degraded {
            effective_lag_seconds,
            quorum_age_seconds,
            unwitnessed_age_seconds,
        }
    } else {
        TransparencyFreshnessStatus::Expired {
            effective_lag_seconds,
            quorum_age_seconds,
            unwitnessed_age_seconds,
        }
    }
}
