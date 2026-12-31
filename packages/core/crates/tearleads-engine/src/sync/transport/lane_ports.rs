//! Borrowed host I/O and verification ports shared across sync lane passes.

use tearleads_client::ports::{BulkCryptoPort, ClockPort, HttpPort, RngPort, StoragePort};

use crate::sync::proj::projections_wire::HeldProjectionCitations;
use crate::sync::transport::http::SyncHttpClient;

/// Borrowed I/O and verification handles passed into each
/// [`crate::sync::transport::coordinator_types::SyncLaneExecutor`] call.
pub struct SyncLanePorts<'a, 'c, S, H, C, K, R>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    C: BulkCryptoPort + ?Sized,
    K: ClockPort + ?Sized,
    R: RngPort + ?Sized,
{
    /// Local SQLite persistence port.
    pub storage: &'a mut S,
    /// Authenticated sync HTTP client.
    pub client: &'a mut SyncHttpClient<'c, H, K>,
    /// Bulk AES-256-GCM / SHA-256 crypto port.
    pub crypto: &'a C,
    /// Cryptographic RNG port.
    pub rng: &'a mut R,
    /// Shared held projection citations cache.
    pub held_citations: &'a mut HeldProjectionCitations,
}

impl<'a, 'c, S, H, C, K, R> SyncLanePorts<'a, 'c, S, H, C, K, R>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    C: BulkCryptoPort + ?Sized,
    K: ClockPort + ?Sized,
    R: RngPort + ?Sized,
{
    /// Bundles borrowed I/O and verification ports for one lane pass.
    #[inline]
    pub fn new(
        storage: &'a mut S,
        client: &'a mut SyncHttpClient<'c, H, K>,
        crypto: &'a C,
        rng: &'a mut R,
        held_citations: &'a mut HeldProjectionCitations,
    ) -> Self {
        Self {
            storage,
            client,
            crypto,
            rng,
            held_citations,
        }
    }

    /// Reborrows every port handle for a shorter nested call without consuming `self`.
    #[inline]
    pub fn reborrow(&mut self) -> SyncLanePorts<'_, 'c, S, H, C, K, R> {
        SyncLanePorts {
            storage: self.storage,
            client: self.client,
            crypto: self.crypto,
            rng: self.rng,
            held_citations: self.held_citations,
        }
    }
}

impl<S, H, C, K, R> std::fmt::Debug for SyncLanePorts<'_, '_, S, H, C, K, R>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    C: BulkCryptoPort + ?Sized,
    K: ClockPort + ?Sized,
    R: RngPort + ?Sized,
{
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("SyncLanePorts").finish_non_exhaustive()
    }
}
