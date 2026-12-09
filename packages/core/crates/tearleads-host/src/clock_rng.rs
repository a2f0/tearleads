//! Production native [`ClockPort`] (`SystemTime`) and [`RngPort`] (OS CSPRNG
//! via `getrandom`).

use std::time::{SystemTime, UNIX_EPOCH};

use tearleads_client::ports::{ClockPort, PortError, RngPort};

/// Production wall-clock [`ClockPort`] backed by [`SystemTime::now`].
#[derive(Debug, Default, Clone, Copy)]
pub struct NativeClock;

impl NativeClock {
    /// Formats the current UTC instant as `YYYY-MM-DDTHH:MM:SS.mmmZ`.
    #[must_use]
    pub fn now_iso(&self) -> String {
        format_utc_iso_ms(self.now_ms())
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

/// Formats Unix epoch milliseconds as strict UTC ISO-8601 (`YYYY-MM-DDTHH:MM:SS.mmmZ`).
#[must_use]
pub fn format_utc_iso_ms(ms: u64) -> String {
    let secs = ms / 1_000;
    let millis = ms % 1_000;
    let days = secs / 86_400;
    let rem = secs % 86_400;
    let hour = rem / 3_600;
    let minute = (rem % 3_600) / 60;
    let second = rem % 60;
    let (year, month, day) = civil_from_days(i64::try_from(days).unwrap_or(0));
    format!("{year:04}-{month:02}-{day:02}T{hour:02}:{minute:02}:{second:02}.{millis:03}Z")
}

/// Howard Hinnant's civil-from-days algorithm (UTC Gregorian calendar).
fn civil_from_days(days_since_epoch: i64) -> (i64, u32, u32) {
    let shifted = days_since_epoch + 719_468;
    let era = if shifted >= 0 {
        shifted
    } else {
        shifted - 146_096
    } / 146_097;
    let doe = (shifted - era * 146_097).cast_unsigned();
    let yoe = (doe - doe / 1_460 + doe / 36_524 - doe / 146_096) / 365;
    let base_year = yoe.cast_signed() + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let day_num = doy - (153 * mp + 2) / 5 + 1;
    let month_num = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = base_year + i64::from(month_num <= 2);
    (
        year,
        u32::try_from(month_num).unwrap_or(1),
        u32::try_from(day_num).unwrap_or(1),
    )
}

/// Production OS CSPRNG [`RngPort`] backed by [`getrandom::fill`].
#[derive(Debug, Default, Clone, Copy)]
pub struct NativeRng;

impl RngPort for NativeRng {
    fn fill_bytes(&mut self, dest: &mut [u8]) -> Result<(), PortError> {
        getrandom::fill(dest).map_err(|err| PortError::Io(format!("OS CSPRNG failed: {err}")))
    }
}
