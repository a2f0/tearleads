//! Production native [`ClockPort`] (`SystemTime`) and [`RngPort`] (OS CSPRNG
//! via `getrandom`).

use std::time::{SystemTime, UNIX_EPOCH};

use tearleads_client::ports::{ClockPort, PortError, RngPort};
use tearleads_core::dates::format_epoch_ms_iso;

/// Production wall-clock [`ClockPort`] backed by [`SystemTime::now`].
#[derive(Debug, Default, Clone, Copy)]
pub struct NativeClock;

impl NativeClock {
    /// Formats the current UTC instant as `YYYY-MM-DDTHH:MM:SS.mmmZ`.
    #[must_use]
    pub fn now_iso(&self) -> String {
        format_epoch_ms_iso(self.now_ms())
    }
}

impl ClockPort for NativeClock {
    fn now_ms(&self) -> u64 {
        let elapsed = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap_or_default();
        u64::try_from(elapsed.as_millis()).unwrap_or(u64::MAX)
    }
}

/// Production OS CSPRNG [`RngPort`] backed by [`getrandom::fill`].
#[derive(Debug, Default, Clone, Copy)]
pub struct NativeRng;

impl RngPort for NativeRng {
    fn fill_bytes(&mut self, dest: &mut [u8]) -> Result<(), PortError> {
        getrandom::fill(dest).map_err(|err| PortError::Io(format!("OS CSPRNG failed: {err}")))
    }
}
