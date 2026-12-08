//! Exact heap-allocation and peak-live-byte tracker wrapping `std::alloc::System`.
//!
//! Counting is gated behind a single relaxed atomic flag so timed benchmark
//! loops run with minimal overhead, while a dedicated allocation pass records
//! exact per-operation heap churn and peak live bytes (a direct proxy for
//! non-shrinking WASM linear-memory growth).

use std::alloc::{GlobalAlloc, Layout, System};
use std::sync::Mutex;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};

static TRACKING_ACTIVE: AtomicBool = AtomicBool::new(false);
static ALLOC_COUNT: AtomicU64 = AtomicU64::new(0);
static REALLOC_COUNT: AtomicU64 = AtomicU64::new(0);
static DEALLOC_COUNT: AtomicU64 = AtomicU64::new(0);
static ALLOC_BYTES: AtomicU64 = AtomicU64::new(0);
static LIVE_BYTES: AtomicU64 = AtomicU64::new(0);
static PEAK_LIVE_BYTES: AtomicU64 = AtomicU64::new(0);
static TRACKER_LOCK: Mutex<()> = Mutex::new(());

/// Forwarding global allocator that records counts and peak live bytes when enabled.
#[derive(Debug, Clone, Copy, Default)]
pub(crate) struct CountingAllocator;

/// Heap allocation metrics recorded across one measured pass.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub(crate) struct AllocationStats {
    /// Total `alloc` calls during the pass.
    pub(crate) allocs: u64,
    /// Total `realloc` calls during the pass.
    pub(crate) reallocs: u64,
    /// Total `dealloc` calls during the pass.
    pub(crate) deallocs: u64,
    /// Cumulative bytes requested from `alloc` and growing `realloc` calls.
    pub(crate) alloc_bytes: u64,
    /// High-water mark of net live bytes allocated during the pass.
    pub(crate) peak_live_bytes: u64,
}

fn update_peak(candidate: u64) {
    let mut prev = PEAK_LIVE_BYTES.load(Ordering::Relaxed);
    while candidate > prev {
        match PEAK_LIVE_BYTES.compare_exchange_weak(
            prev,
            candidate,
            Ordering::Relaxed,
            Ordering::Relaxed,
        ) {
            Ok(_) => break,
            Err(actual) => prev = actual,
        }
    }
}

fn saturating_add_live(delta: u64) {
    let mut prev = LIVE_BYTES.load(Ordering::Relaxed);
    loop {
        let next = prev.saturating_add(delta);
        match LIVE_BYTES.compare_exchange_weak(prev, next, Ordering::Relaxed, Ordering::Relaxed) {
            Ok(_) => {
                update_peak(next);
                break;
            }
            Err(actual) => prev = actual,
        }
    }
}

fn saturating_sub_live(delta: u64) {
    let mut prev = LIVE_BYTES.load(Ordering::Relaxed);
    loop {
        let next = prev.saturating_sub(delta);
        match LIVE_BYTES.compare_exchange_weak(prev, next, Ordering::Relaxed, Ordering::Relaxed) {
            Ok(_) => break,
            Err(actual) => prev = actual,
        }
    }
}

#[allow(unsafe_code)]
// SAFETY: Every method forwards directly to `std::alloc::System` with identical
// pointer/layout arguments and updates only lock-free atomic counters.
unsafe impl GlobalAlloc for CountingAllocator {
    unsafe fn alloc(&self, layout: Layout) -> *mut u8 {
        // SAFETY: Forwarded unchanged to the OS system allocator.
        let ptr = unsafe { System.alloc(layout) };
        if !ptr.is_null() && TRACKING_ACTIVE.load(Ordering::Relaxed) {
            let size = layout.size() as u64;
            ALLOC_COUNT.fetch_add(1, Ordering::Relaxed);
            ALLOC_BYTES.fetch_add(size, Ordering::Relaxed);
            saturating_add_live(size);
        }
        ptr
    }

    unsafe fn dealloc(&self, ptr: *mut u8, layout: Layout) {
        if TRACKING_ACTIVE.load(Ordering::Relaxed) {
            let size = layout.size() as u64;
            DEALLOC_COUNT.fetch_add(1, Ordering::Relaxed);
            saturating_sub_live(size);
        }
        // SAFETY: Forwarded unchanged to the OS system allocator.
        unsafe { System.dealloc(ptr, layout) };
    }

    unsafe fn realloc(&self, ptr: *mut u8, layout: Layout, new_size: usize) -> *mut u8 {
        // SAFETY: Forwarded unchanged to the OS system allocator.
        let new_ptr = unsafe { System.realloc(ptr, layout, new_size) };
        if !new_ptr.is_null() && TRACKING_ACTIVE.load(Ordering::Relaxed) {
            let old_bytes = layout.size() as u64;
            let new_bytes = new_size as u64;
            REALLOC_COUNT.fetch_add(1, Ordering::Relaxed);
            if new_bytes >= old_bytes {
                let growth = new_bytes - old_bytes;
                ALLOC_BYTES.fetch_add(growth, Ordering::Relaxed);
                saturating_add_live(growth);
            } else {
                saturating_sub_live(old_bytes - new_bytes);
            }
        }
        new_ptr
    }
}

struct ActiveGuard;

impl Drop for ActiveGuard {
    fn drop(&mut self) {
        TRACKING_ACTIVE.store(false, Ordering::SeqCst);
    }
}

/// Runs `work` once with allocation tracking enabled and returns exact totals.
pub(crate) fn measure_allocations<F: FnMut()>(mut work: F) -> AllocationStats {
    let _lock = TRACKER_LOCK
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner);
    ALLOC_COUNT.store(0, Ordering::SeqCst);
    REALLOC_COUNT.store(0, Ordering::SeqCst);
    DEALLOC_COUNT.store(0, Ordering::SeqCst);
    ALLOC_BYTES.store(0, Ordering::SeqCst);
    LIVE_BYTES.store(0, Ordering::SeqCst);
    PEAK_LIVE_BYTES.store(0, Ordering::SeqCst);

    TRACKING_ACTIVE.store(true, Ordering::SeqCst);
    let guard = ActiveGuard;
    work();
    drop(guard);

    AllocationStats {
        allocs: ALLOC_COUNT.load(Ordering::SeqCst),
        reallocs: REALLOC_COUNT.load(Ordering::SeqCst),
        deallocs: DEALLOC_COUNT.load(Ordering::SeqCst),
        alloc_bytes: ALLOC_BYTES.load(Ordering::SeqCst),
        peak_live_bytes: PEAK_LIVE_BYTES.load(Ordering::SeqCst),
    }
}

#[cfg(test)]
mod tests {
    use std::hint::black_box;

    use super::*;

    #[test]
    fn tracks_vec_allocations_and_peak_live_bytes() {
        let stats = measure_allocations(|| {
            let buf: Vec<u8> = black_box(vec![7_u8; 4096]);
            assert_eq!(buf.len(), 4096);
        });
        assert!(stats.allocs >= 1);
        assert!(stats.alloc_bytes >= 4096);
        assert!(stats.peak_live_bytes >= 4096);
        assert!(stats.deallocs >= 1);
    }
}
