//! Borrowed host I/O and verification ports shared across sync lane passes.

use std::fmt;
use std::marker::PhantomData;

use tearleads_client::ports::{BulkCryptoPort, ClockPort, HttpPort, RngPort, StoragePort};

use crate::sync::proj::projections_wire::HeldProjectionCitations;
use crate::sync::steps::step_http::StepPorts;
use crate::sync::transport::http::SyncHttpClient;

/// The types of the ports that a lane runs on: those of its step machines, and those of
/// its HTTP client.
pub trait PortTypes: StepPorts {
    /// HTTP port type.
    type Http: HttpPort + ?Sized;
    /// Clock port type.
    type Clock: ClockPort + ?Sized;
}

type PortsMarker<S, H, C, K, R> =
    PhantomData<fn() -> (*const S, *const H, *const C, *const K, *const R)>;

/// The [`PortTypes`] of five given ports.
pub struct Ports<S: ?Sized, H: ?Sized, C: ?Sized, K: ?Sized, R: ?Sized>(PortsMarker<S, H, C, K, R>);

impl<S, H, C, K, R> StepPorts for Ports<S, H, C, K, R>
where
    S: StoragePort + ?Sized,
    H: ?Sized,
    C: BulkCryptoPort + ?Sized,
    K: ?Sized,
    R: RngPort + ?Sized,
{
    type Storage = S;
    type Crypto = C;
    type Rng = R;
}

impl<S, H, C, K, R> PortTypes for Ports<S, H, C, K, R>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    C: BulkCryptoPort + ?Sized,
    K: ClockPort + ?Sized,
    R: RngPort + ?Sized,
{
    type Http = H;
    type Clock = K;
}

impl<S: ?Sized, H: ?Sized, C: ?Sized, K: ?Sized, R: ?Sized> fmt::Debug for Ports<S, H, C, K, R> {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("Ports")
    }
}

/// Borrowed I/O and verification handles passed into each
/// [`crate::sync::transport::coordinator_types::SyncLaneExecutor`] call.
pub struct SyncLanePorts<'a, 'c, P: PortTypes> {
    /// Local SQLite persistence port.
    pub storage: &'a mut P::Storage,
    /// Authenticated sync HTTP client.
    pub client: &'a mut SyncHttpClient<'c, P::Http, P::Clock>,
    /// Bulk AES-256-GCM / SHA-256 crypto port.
    pub crypto: &'a P::Crypto,
    /// Cryptographic RNG port.
    pub rng: &'a mut P::Rng,
    /// Shared held projection citations cache.
    pub held_citations: &'a mut HeldProjectionCitations,
}

impl<'a, 'c, S, H, C, K, R> SyncLanePorts<'a, 'c, Ports<S, H, C, K, R>>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    C: BulkCryptoPort + ?Sized,
    K: ClockPort + ?Sized,
    R: RngPort + ?Sized,
{
    /// Bundles borrowed I/O and verification ports for one lane pass.
    #[inline]
    pub const fn new(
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
}

impl<'c, P: PortTypes> SyncLanePorts<'_, 'c, P> {
    /// Reborrows every port handle for a shorter nested call without consuming `self`.
    #[inline]
    pub const fn reborrow(&mut self) -> SyncLanePorts<'_, 'c, P> {
        SyncLanePorts {
            storage: self.storage,
            client: self.client,
            crypto: self.crypto,
            rng: self.rng,
            held_citations: self.held_citations,
        }
    }
}

impl<P: PortTypes> fmt::Debug for SyncLanePorts<'_, '_, P> {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("SyncLanePorts").finish_non_exhaustive()
    }
}
