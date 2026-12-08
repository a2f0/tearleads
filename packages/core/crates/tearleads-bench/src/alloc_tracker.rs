//! Heap-allocation and net heap-delta tracker wrapping `std::alloc::System`.
//!
//! Counting is gated behind a single relaxed atomic flag so timed benchmark
//! loops run with minimal overhead, while a dedicated allocation pass records
//! per-operation heap churn and peak net heap delta (a proxy for non-shrinking
//! WASM linear-memory growth).

use std::alloc::{GlobalAlloc, Layout, System};
use std::cell::Cell;
use std::sync::Mutex;
use std::sync::atomic::{AtomicBool, AtomicI64, AtomicU64, Ordering};

static TRACKING_ACTIVE: AtomicBool = AtomicBool::new(false);
static ALLOC_COUNT: AtomicU64 = AtomicU64::new(0);
static REALLOC_COUNT: AtomicU64 = AtomicU64::new(0);
static DEALLOC_COUNT: AtomicU64 = AtomicU64::new(0);
static ALLOC_BYTES: AtomicU64 = AtomicU64::new(0);
static NET_LIVE_BYTES: AtomicI64 = AtomicI64::new(0);
static PEAK_LIVE_BYTES: AtomicU64 = AtomicU64::new(0);
static TRACKER_LOCK: Mutex<()> = Mutex::new(());

thread_local! {
    // Const-initialized Copy TLS slot: uses static TLS with no heap allocation
    // or destructor registration, so reading it inside GlobalAlloc cannot
    // recurse or panic.
    static TRACK_THIS_THREAD: Cell<bool> = const { Cell::new(false) };
}

#[inline]
fn is_tracking_current_thread() -> bool {
    TRACKING_ACTIVE.load(Ordering::Relaxed)
        && TRACK_THIS_THREAD.try_with(Cell::get).unwrap_or(false)
}

/// Forwarding global allocator that records counts and peak net heap delta when enabled.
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
    /// Peak net heap delta (`max(0, live_delta)`) observed during the pass.
    ///
    /// Freeing memory allocated before tracking began reduces the signed net
    /// delta below zero instead of clamping at zero, preventing artificially
    /// inflated peaks after releasing pre-existing buffers.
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

fn add_net_live(delta: u64) {
    let signed_delta = i64::try_from(delta).unwrap_or(i64::MAX);
    let mut prev = NET_LIVE_BYTES.load(Ordering::Relaxed);
    loop {
        let next = prev.saturating_add(signed_delta);
        match NET_LIVE_BYTES.compare_exchange_weak(prev, next, Ordering::Relaxed, Ordering::Relaxed)
        {
            Ok(_) => {
                if let Ok(positive) = u64::try_from(next) {
                    update_peak(positive);
                }
                break;
            }
            Err(actual) => prev = actual,
        }
    }
}

fn sub_net_live(delta: u64) {
    let signed_delta = i64::try_from(delta).unwrap_or(i64::MAX);
    let mut prev = NET_LIVE_BYTES.load(Ordering::Relaxed);
    loop {
        let next = prev.saturating_sub(signed_delta);
        match NET_LIVE_BYTES.compare_exchange_weak(prev, next, Ordering::Relaxed, Ordering::Relaxed)
        {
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
        if !ptr.is_null() && is_tracking_current_thread() {
            let size = layout.size() as u64;
            ALLOC_COUNT.fetch_add(1, Ordering::Relaxed);
            ALLOC_BYTES.fetch_add(size, Ordering::Relaxed);
            add_net_live(size);
        }
        ptr
    }

    unsafe fn dealloc(&self, ptr: *mut u8, layout: Layout) {
        if is_tracking_current_thread() {
            let size = layout.size() as u64;
            DEALLOC_COUNT.fetch_add(1, Ordering::Relaxed);
            sub_net_live(size);
        }
        // SAFETY: Forwarded unchanged to the OS system allocator.
        unsafe { System.dealloc(ptr, layout) };
    }

    unsafe fn realloc(&self, ptr: *mut u8, layout: Layout, new_size: usize) -> *mut u8 {
        // SAFETY: Forwarded unchanged to the OS system allocator.
        let new_ptr = unsafe { System.realloc(ptr, layout, new_size) };
        if !new_ptr.is_null() && is_tracking_current_thread() {
            let old_bytes = layout.size() as u64;
            let new_bytes = new_size as u64;
            REALLOC_COUNT.fetch_add(1, Ordering::Relaxed);
            if new_bytes >= old_bytes {
                let growth = new_bytes - old_bytes;
                ALLOC_BYTES.fetch_add(growth, Ordering::Relaxed);
                add_net_live(growth);
            } else {
                sub_net_live(old_bytes - new_bytes);
            }
        }
        new_ptr
    }
}

struct ActiveGuard;

impl Drop for ActiveGuard {
    fn drop(&mut self) {
        TRACKING_ACTIVE.store(false, Ordering::SeqCst);
        let _ = TRACK_THIS_THREAD.try_with(|active| active.set(false));
    }
}

/// Runs `work` once with allocation tracking enabled on the calling thread and
/// returns counters plus `work`'s output.
pub(crate) fn measure_allocations<T, F: FnMut() -> T>(mut work: F) -> (AllocationStats, T) {
    let _lock = TRACKER_LOCK
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner);
    ALLOC_COUNT.store(0, Ordering::SeqCst);
    REALLOC_COUNT.store(0, Ordering::SeqCst);
    DEALLOC_COUNT.store(0, Ordering::SeqCst);
    ALLOC_BYTES.store(0, Ordering::SeqCst);
    NET_LIVE_BYTES.store(0, Ordering::SeqCst);
    PEAK_LIVE_BYTES.store(0, Ordering::SeqCst);

    TRACK_THIS_THREAD.with(|active| active.set(true));
    let guard = ActiveGuard;
    TRACKING_ACTIVE.store(true, Ordering::SeqCst);
    let output = work();
    drop(guard);

    let stats = AllocationStats {
        allocs: ALLOC_COUNT.load(Ordering::SeqCst),
        reallocs: REALLOC_COUNT.load(Ordering::SeqCst),
        deallocs: DEALLOC_COUNT.load(Ordering::SeqCst),
        alloc_bytes: ALLOC_BYTES.load(Ordering::SeqCst),
        peak_live_bytes: PEAK_LIVE_BYTES.load(Ordering::SeqCst),
    };
    (stats, output)
}

#[cfg(test)]
mod tests {
    use std::hint::black_box;

    use super::*;

    #[test]
    fn tracks_vec_allocations_and_peak_live_bytes() {
        let (stats, ()) = measure_allocations(|| {
            let buf: Vec<u8> = black_box(vec![7_u8; 4096]);
            assert_eq!(buf.len(), 4096);
        });
        assert!(stats.allocs >= 1);
        assert!(stats.alloc_bytes >= 4096);
        assert!(stats.peak_live_bytes >= 4096);
        assert!(stats.deallocs >= 1);
    }

    #[test]
    fn signed_net_delta_accounts_for_freeing_preexisting_memory() {
        // Hold TRACKER_LOCK with TRACKING_ACTIVE = false so parallel cargo-test
        // threads never mutate NET_LIVE_BYTES/PEAK_LIVE_BYTES during this check.
        let _lock = TRACKER_LOCK
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        NET_LIVE_BYTES.store(0, Ordering::SeqCst);
        PEAK_LIVE_BYTES.store(0, Ordering::SeqCst);

        sub_net_live(2048);
        assert_eq!(NET_LIVE_BYTES.load(Ordering::SeqCst), -2048);
        assert_eq!(PEAK_LIVE_BYTES.load(Ordering::SeqCst), 0);

        add_net_live(3072);
        assert_eq!(NET_LIVE_BYTES.load(Ordering::SeqCst), 1024);
        assert_eq!(PEAK_LIVE_BYTES.load(Ordering::SeqCst), 1024);
    }

    #[test]
    fn ignores_allocations_and_deallocations_from_other_threads() {
        use std::sync::Arc;

        let stop = Arc::new(AtomicBool::new(false));
        let ready = Arc::new(AtomicBool::new(false));
        let bg_stop = Arc::clone(&stop);
        let bg_ready = Arc::clone(&ready);
        let worker = std::thread::spawn(move || {
            let mut buffers: Vec<Vec<u8>> = (0..16).map(|_| vec![1_u8; 65_536]).collect();
            bg_ready.store(true, Ordering::Release);
            while !bg_stop.load(Ordering::Acquire) {
                buffers.pop();
                buffers.push(black_box(vec![2_u8; 65_536]));
                std::thread::yield_now();
            }
        });
        while !ready.load(Ordering::Acquire) {
            std::thread::yield_now();
        }
        let mut isolated = true;
        for _ in 0..32 {
            let (stats, ()) = measure_allocations(|| {
                std::thread::yield_now();
                let buf: Vec<u8> = black_box(vec![7_u8; 4096]);
                assert_eq!(buf.len(), 4096);
            });
            if stats.peak_live_bytes < 4096 || stats.alloc_bytes >= 65_536 {
                isolated = false;
                break;
            }
        }
        stop.store(true, Ordering::Release);
        worker.join().expect("background allocator thread panicked");
        assert!(
            isolated,
            "other thread's heap churn leaked into tracked stats"
        );
    }
}
