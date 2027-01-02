//! Real witnessed RFC 9162 transparency log, fault-injection schedule, and
//! Gate 3 proof-envelope wire handlers for [`crate::SimServer`] and
//! [`crate::AppWorld`] (`#3771`).

pub mod faults;
pub mod harvest;
pub mod log;
pub mod select;
pub mod wire;

pub use faults::{SimTransparencyAudit, TransparencyFault, TransparencyFaultRule};
pub use log::{SIM_TRANSPARENCY_LOG_ID, SimTransparencyConfig, SimTransparencyLog};

use tearleads_client::repos::document_attribution::{
    VerifiedAttributionSpan, list_document_verified_attribution,
};
use tearleads_client::repos::incidents::{SecurityIncidentRecord, list_security_incidents};
use tearleads_client::repos::transparency_pins::{
    TransparencyLogPin, get_transparency_log_pin, list_transparency_log_pins,
};

use crate::app_device::{APP_KIND, AppDevice};
use crate::app_world::AppWorld;
use crate::error::SimError;
use crate::server_types::SimServer;

impl AppWorld {
    /// Creates a world with real witnessed Gate 3 RFC 9162 transparency log
    /// enforcement active from genesis enrollment onward.
    ///
    /// # Errors
    /// Returns [`SimError`] if keygen, database, enrollment, or signing fails.
    pub fn new_with_transparency(seed: u64, device_names: &[&str]) -> Result<Self, SimError> {
        Self::new_inner(seed, device_names, Some(SimTransparencyConfig::local()))
    }

    /// Creates a world with Gate 3 transparency enforcement configured by `config`.
    ///
    /// # Errors
    /// Returns [`SimError`] if keygen, database, enrollment, or signing fails.
    pub fn new_with_transparency_config(
        seed: u64,
        device_names: &[&str],
        config: SimTransparencyConfig,
    ) -> Result<Self, SimError> {
        Self::new_inner(seed, device_names, Some(config))
    }

    /// Advances the simulated cluster wall clock by `delta_ms` milliseconds.
    pub fn advance_clock_ms(&mut self, delta_ms: u64) {
        self.clock.advance(delta_ms);
    }

    /// Current simulated cluster wall-clock time in Unix epoch seconds.
    #[must_use]
    pub fn now_unix_seconds(&self) -> u64 {
        self.clock.cluster_ms() / 1_000
    }
}

/// Complete server-side transparency state attached to [`SimServer`] when
/// Gate 3 enforcement is enabled.
#[derive(Debug)]
pub struct SimTransparencyState {
    /// Append-only witnessed RFC 9162 Merkle transparency log.
    pub log: SimTransparencyLog,
    /// Ordered adversarial fault rules evaluated on transparency responses and follow-ups.
    pub faults: Vec<TransparencyFaultRule>,
    /// Telemetry counters for served proof envelopes, follow-ups, and injected faults.
    pub audit: SimTransparencyAudit,
}

impl SimTransparencyState {
    /// Creates a new enabled transparency state with deterministic keys from `seed`.
    ///
    /// # Errors
    /// Returns [`SimError`] if key generation or manifest serialization fails.
    pub fn new(seed: u64, config: SimTransparencyConfig) -> Result<Self, SimError> {
        Ok(Self {
            log: SimTransparencyLog::new(seed, config)?,
            faults: Vec::new(),
            audit: SimTransparencyAudit::default(),
        })
    }
}

impl SimServer {
    /// Enables the real witnessed RFC 9162 transparency log on this server
    /// using the default local 1-of-1 configuration.
    ///
    /// # Errors
    /// Returns [`SimError`] if key generation or manifest serialization fails.
    pub fn enable_transparency(&mut self, seed: u64) -> Result<String, SimError> {
        self.enable_transparency_with_config(seed, SimTransparencyConfig::local())
    }

    /// Enables the real witnessed RFC 9162 transparency log on this server
    /// with an explicit [`SimTransparencyConfig`].
    ///
    /// # Errors
    /// Returns [`SimError`] if key generation or manifest serialization fails.
    pub fn enable_transparency_with_config(
        &mut self,
        seed: u64,
        config: SimTransparencyConfig,
    ) -> Result<String, SimError> {
        let state = SimTransparencyState::new(seed, config)?;
        let manifest_json = state.log.manifest_json().to_owned();
        self.transparency = Some(state);
        Ok(manifest_json)
    }

    /// Returns the serialized canonical JSON trust manifest if transparency is enabled.
    #[must_use]
    pub fn transparency_manifest_json(&self) -> Option<String> {
        self.transparency
            .as_ref()
            .map(|t| t.log.manifest_json().to_owned())
    }

    /// Returns the active global `logId` if transparency is enabled.
    #[must_use]
    pub fn transparency_log_id(&self) -> Option<String> {
        self.transparency
            .as_ref()
            .map(|t| t.log.log_id().to_owned())
    }

    /// Adds a transparency fault rule evaluated on matching responses or follow-ups.
    pub fn push_transparency_fault(&mut self, rule: TransparencyFaultRule) {
        if let Some(state) = self.transparency.as_mut() {
            state.faults.push(rule);
        }
    }

    /// Removes all active transparency fault rules.
    pub fn clear_transparency_faults(&mut self) {
        if let Some(state) = self.transparency.as_mut() {
            state.faults.clear();
        }
    }
}

impl AppDevice {
    /// Returns this device's durable `transparency_log_pins` row for `log_id`.
    ///
    /// # Errors
    /// Returns [`SimError`] if the app is closed or SQLite fails.
    pub fn transparency_log_pin(
        &mut self,
        log_id: &str,
    ) -> Result<Option<TransparencyLogPin>, SimError> {
        let db = self.database()?;
        Ok(get_transparency_log_pin(db, log_id)?)
    }

    /// Lists all durable `transparency_log_pins` rows stored on this device.
    ///
    /// # Errors
    /// Returns [`SimError`] if the app is closed or SQLite fails.
    pub fn transparency_log_pins(&mut self) -> Result<Vec<TransparencyLogPin>, SimError> {
        let db = self.database()?;
        Ok(list_transparency_log_pins(db)?)
    }

    /// Lists durable `security_incidents` recorded on this device.
    ///
    /// # Errors
    /// Returns [`SimError`] if the app is closed or SQLite fails.
    pub fn security_incidents(&mut self) -> Result<Vec<SecurityIncidentRecord>, SimError> {
        let db = self.database()?;
        Ok(list_security_incidents(db, 100)?)
    }

    /// Lists persisted verified attribution spans (including transparency proof
    /// coordinates) for `local_id` on this device.
    ///
    /// # Errors
    /// Returns [`SimError`] if the app is closed or SQLite fails.
    pub fn verified_attribution_spans(
        &mut self,
        local_id: &str,
    ) -> Result<Vec<VerifiedAttributionSpan>, SimError> {
        let db = self.database()?;
        Ok(list_document_verified_attribution(db, APP_KIND, local_id)?)
    }
}

#[cfg(test)]
mod tests_adversarial_matrix;
#[cfg(test)]
pub(crate) mod tests_bolero_transparency;
#[cfg(test)]
mod tests_select;
#[cfg(test)]
mod tests_threat_matrix;
