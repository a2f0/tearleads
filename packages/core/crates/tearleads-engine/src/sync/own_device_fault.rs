//! Why this install must not sign, and the codes that a host tells the reasons apart by.

use thiserror::Error;

/// Why this install must not sign for its user.
#[derive(Debug, Clone, PartialEq, Eq, Error)]
pub enum OwnDeviceFault {
    /// It has no enrolled device, and was not given a key that may sign instead.
    #[error("this device is not enrolled, so it cannot sign for its user")]
    NotEnrolled,
    /// It knows its account, but has no device of it.
    #[error("this install has no device of its account, which may have removed it")]
    Unknown,
    /// Its device was removed. A root key that it still holds signs nothing.
    #[error("this device was removed from the user's devices")]
    Removed {
        /// The user whose devices no longer list it.
        user_id: String,
    },
    /// The server does not know its device's key. That answer is not signed.
    #[error("the server does not know this device")]
    Unregistered,
    /// Its device is in use, so a pairing puts no other one in its place.
    #[error("this device is still registered with its account")]
    StillRegistered,
    /// What it stored of its device cannot be read, so it may have been removed.
    #[error("the stored keys of this device cannot be read: {0}")]
    Unreadable(String),
}

impl OwnDeviceFault {
    /// The code that a host tells them apart by.
    #[must_use]
    pub const fn code(&self) -> &'static str {
        match self {
            Self::Removed { .. } => "device_removed",
            Self::NotEnrolled => "enrollment_required",
            Self::Unknown => "device_unknown",
            Self::Unregistered => "device_unregistered",
            Self::StillRegistered => "device_still_registered",
            Self::Unreadable(_) => "device_unreadable",
        }
    }
}
