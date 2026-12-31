//! Resumable form of [`crate::sync::trust::device_chain::sync_user_device_chain`].

use serde_json::Value;
use tearleads_client::ports::{HttpMethod, HttpRequest, HttpResponse, PortError, StoragePort};
use tearleads_client::repos::RepoError;
use tearleads_client::repos::identity_pins::{
    TrustedUserIdentityPin, UserDeviceChainCheckpoint, device_chain_scope,
    get_user_device_chain_checkpoint,
};
use tearleads_core::hash::sha256_bytes;
use tearleads_core::keying::device::progress::UserDeviceChain;

use crate::sync::runner::executor_peer_warmup::{
    chain_matches_in_scope, lookup_stored_pin, trusted_user_chain_in_scope,
};
use crate::sync::trust::device_chain::{
    FetchedDeviceChainPages, MAX_DEVICE_CHAIN_PAGES, SyncUserDeviceChainParams,
    SyncedUserDeviceChain, device_chain_page_path, finalize_device_chain_sync,
};
pub(crate) use crate::sync::trust::parse::device_chain_parse::DeviceChainPageWire;
use crate::sync::trust::parse::device_chain_parse::parse_device_chain_page;
use crate::sync::{SyncError, f64_to_u64, hex_lower, validate_path_segment};

/// Trust scope of a resolved user root identity pin.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum PinScope {
    /// Global pin from `trusted_user_identity_pins`.
    Global,
    /// Organization-scoped observed pin from `organization_observed_identity_pins`.
    Org(String),
}

impl PinScope {
    pub(crate) fn as_org(&self) -> Option<&str> {
        match self {
            Self::Global => None,
            Self::Org(org_id) => Some(org_id.as_str()),
        }
    }
}

pub(crate) struct PreparedDeviceChainSync {
    pub(crate) root_signing_fp: String,
    pub(crate) root_recovery_fp: String,
    pub(crate) pin_scope: PinScope,
    pub(crate) stored_cp: Option<UserDeviceChainCheckpoint>,
    pub(crate) start_version: u64,
    pub(crate) starting_head_hash: Option<String>,
}

pub(crate) fn prepare_device_chain_sync<S: StoragePort + ?Sized>(
    storage: &mut S,
    api_origin: &str,
    organization_id: Option<&str>,
    user_id: &str,
    root_signing_public_key: &[u8],
    root_recovery_public_key: &[u8],
    starting_chain: Option<&UserDeviceChain>,
) -> Result<PreparedDeviceChainSync, SyncError> {
    validate_path_segment(user_id, "userId")?;
    let root_signing_fp = hex_lower(&sha256_bytes(root_signing_public_key));
    let root_recovery_fp = hex_lower(&sha256_bytes(root_recovery_public_key));
    let pin_scope = verify_root_identity_pin(
        storage,
        api_origin,
        organization_id,
        user_id,
        &root_signing_fp,
        &root_recovery_fp,
    )?;
    let stored_cp = get_user_device_chain_checkpoint(
        storage,
        api_origin,
        user_id,
        &root_signing_fp,
        &root_recovery_fp,
    )?;
    let start_version = match starting_chain {
        Some(c) => f64_to_u64(c.head_version)?,
        None => 0,
    };
    let starting_head_hash = starting_chain.and_then(|c| c.head_state_hash.clone());
    Ok(PreparedDeviceChainSync {
        root_signing_fp,
        root_recovery_fp,
        pin_scope,
        stored_cp,
        start_version,
        starting_head_hash,
    })
}

#[inline(never)]
fn check_root_pin_match(
    looked_up: Option<(TrustedUserIdentityPin, PinScope)>,
    api_origin: &str,
    user_id: &str,
    root_signing_fp: &str,
    root_recovery_fp: &str,
) -> Result<PinScope, SyncError> {
    let Some((pin, scope)) = looked_up else {
        return Err(SyncError::Protocol(format!(
            "user root identity for {user_id} is not pinned in trusted_user_identity_pins or organization_observed_identity_pins; pin identity before syncing device chain"
        )));
    };
    if pin.signing_key_fingerprint != root_signing_fp
        || pin.encapsulation_key_fingerprint != root_recovery_fp
    {
        let table = match scope {
            PinScope::Global => "trusted_user_identity_pins",
            PinScope::Org(_) => "organization_observed_identity_pins",
        };
        return Err(RepoError::equivocation_detected(format!("{table}:{api_origin}/{user_id}"), format!(
                "supplied root keys ({root_signing_fp}:{root_recovery_fp}) disagree with pinned identity ({}:{})",
                pin.signing_key_fingerprint, pin.encapsulation_key_fingerprint
            ))
        .into());
    }
    Ok(scope)
}

#[inline(never)]
fn verify_root_identity_pin<S: StoragePort + ?Sized>(
    storage: &mut S,
    api_origin: &str,
    organization_id: Option<&str>,
    user_id: &str,
    root_signing_fp: &str,
    root_recovery_fp: &str,
) -> Result<PinScope, SyncError> {
    let looked_up = lookup_stored_pin(storage, api_origin, organization_id, user_id)?;
    check_root_pin_match(
        looked_up,
        api_origin,
        user_id,
        root_signing_fp,
        root_recovery_fp,
    )
}
use crate::sync::steps::step_http::{StepPorts, StepRuntimeDeps, decode_step_json_response};
use crate::sync::transport::verified_read::{
    MAX_VERIFIED_READ_RESTARTS, VerifiedReadCall, VerifiedReadProgress, VerifiedReadStep,
    as_certain_contradiction, as_contradiction, take_read_response,
};

/// Whose chain to read, and from where.
#[derive(Debug, Clone)]
pub(crate) struct DeviceChainTarget {
    pub(crate) organization_id: Option<String>,
    pub(crate) user_id: String,
    pub(crate) root_signing_public_key: Vec<u8>,
    pub(crate) root_recovery_public_key: Vec<u8>,
    pub(crate) starting_chain: Option<UserDeviceChain>,
}

/// Collects the pages of `GET /auth/device-states/{userId}`.
pub(crate) struct DeviceChainPager {
    user_id: String,
    after_version: u64,
    page_count: usize,
    pub(crate) fetched: FetchedDeviceChainPages,
}

impl DeviceChainPager {
    pub(crate) fn new(user_id: &str, after_version: u64) -> Self {
        Self {
            user_id: user_id.to_owned(),
            after_version,
            page_count: 0,
            fetched: FetchedDeviceChainPages {
                links: Vec::new(),
                server_head_version: None,
                server_head_hash: None,
            },
        }
    }

    /// Whether the server has not sent a page yet.
    pub(crate) const fn is_at_first_page(&self) -> bool {
        self.page_count == 0
    }

    /// Path of the next page.
    pub(crate) fn path(&self) -> String {
        device_chain_page_path(&self.user_id, self.after_version)
    }

    /// Adds a page, and returns whether it was the last.
    pub(crate) fn add_page(&mut self, page: DeviceChainPageWire<'_>) -> Result<bool, SyncError> {
        let (after_version, head_version, head_hash, done) =
            parse_device_chain_page(page, self.after_version, &mut self.fetched.links)?;
        self.after_version = after_version;
        self.fetched.server_head_version = head_version;
        self.fetched.server_head_hash = head_hash;
        self.page_count += 1;
        if !done && self.page_count >= MAX_DEVICE_CHAIN_PAGES {
            return Err(SyncError::Protocol(format!(
                "device-states pagination exceeded maximum {MAX_DEVICE_CHAIN_PAGES} pages before reaching chain head"
            )));
        }
        Ok(done)
    }
}

/// Pages, verifies, and checkpoints one user's device chain.
pub(crate) struct DeviceChainSyncStep {
    target: DeviceChainTarget,
    pages: Option<(PreparedDeviceChainSync, DeviceChainPager)>,
    restarts: u8,
    /// Whether another operation moved the checkpoint while the pages were on their way.
    is_overtaken: bool,
}

/// Whether two reads of one checkpoint row saw the same head.
pub(crate) fn same_chain_checkpoint(
    left: Option<&UserDeviceChainCheckpoint>,
    right: Option<&UserDeviceChainCheckpoint>,
) -> bool {
    left.map(|cp| (cp.version, &cp.state_hash)) == right.map(|cp| (cp.version, &cp.state_hash))
}

impl DeviceChainSyncStep {
    pub(crate) const fn new(target: DeviceChainTarget) -> Self {
        Self {
            target,
            pages: None,
            restarts: 0,
            is_overtaken: false,
        }
    }

    pub(in crate::sync) const fn target(&self) -> &DeviceChainTarget {
        &self.target
    }

    fn prepare<S: StoragePort + ?Sized>(
        &self,
        storage: &mut S,
        api_origin: &str,
    ) -> Result<PreparedDeviceChainSync, SyncError> {
        prepare_device_chain_sync(
            storage,
            api_origin,
            self.target.organization_id.as_deref(),
            &self.target.user_id,
            &self.target.root_signing_public_key,
            &self.target.root_recovery_public_key,
            self.target.starting_chain.as_ref(),
        )
    }

    fn begin(&mut self, prep: PreparedDeviceChainSync) -> String {
        let pager = DeviceChainPager::new(&self.target.user_id, prep.start_version);
        let path = pager.path();
        self.pages = Some((prep, pager));
        path
    }
}

/// Where a chain sync on the shared sync runtime stands.
pub(in crate::sync) enum ChainSyncProgress {
    NeedHttp(HttpRequest),
    /// The server has no chain for the user, and this device has verified none.
    NoChain(PinScope),
    Synced(Box<SyncedUserDeviceChain>),
}

/// Refuses that the server shows no chain although this device has verified one. The server
/// never drops a chain, so it withholds it.
fn refuse_no_chain(prep: &PreparedDeviceChainSync) -> Result<(), SyncError> {
    let Some(verified) = &prep.stored_cp else {
        return Ok(());
    };
    let UserDeviceChainCheckpoint {
        identity_trust_domain: origin,
        user_id,
        ..
    } = verified;
    Err(as_certain_contradiction(SyncError::Repo(
        RepoError::rollback_detected(device_chain_scope(origin, user_id), verified.version, 0),
    )))
}

/// Refuses that the server shows less of a user's chain than this device had verified when it
/// asked for the rest, or no chain at all as [`refuse_no_chain`] does.
pub(in crate::sync) fn refuse_withheld_chain(
    api_origin: &str,
    user_id: &str,
    prep: &PreparedDeviceChainSync,
    pages: &FetchedDeviceChainPages,
) -> Result<(), SyncError> {
    if prep.start_version == 0 && pages.links.is_empty() {
        refuse_no_chain(prep)?;
    }
    let shown = pages.server_head_version.unwrap_or(0);
    if shown < prep.start_version {
        let version = |it| i64::try_from(it).unwrap_or(i64::MAX);
        return Err(SyncError::Repo(RepoError::rollback_detected(
            device_chain_scope(api_origin, user_id),
            version(prep.start_version),
            version(shown),
        )));
    }
    Ok(())
}

#[cfg(test)]
#[path = "device_chain_step_scope_tests.rs"]
mod scope_tests;

fn get_chain_request<P: StepPorts>(
    deps: &StepRuntimeDeps<'_, P>,
    path: &str,
) -> Result<ChainSyncProgress, SyncError> {
    deps.env
        .build_json_request(HttpMethod::Get, path, None, true)
        .map(ChainSyncProgress::NeedHttp)
}

impl DeviceChainSyncStep {
    /// Runs one step for background sync, which other operations may overlap.
    pub(in crate::sync) fn step_with_deps<P: StepPorts>(
        &mut self,
        deps: &mut StepRuntimeDeps<'_, P>,
        incoming: Option<Result<HttpResponse, PortError>>,
    ) -> Result<ChainSyncProgress, SyncError> {
        let incoming = incoming.map(decode_step_json_response);
        if self.has_no_chain(incoming.as_ref())? {
            let sig_fp = hex_lower(&sha256_bytes(&self.target.root_signing_public_key));
            let rec_fp = hex_lower(&sha256_bytes(&self.target.root_recovery_public_key));
            let pin_scope = verify_root_identity_pin(
                deps.storage,
                deps.env.api_origin,
                self.target.organization_id.as_deref(),
                &self.target.user_id,
                &sig_fp,
                &rec_fp,
            )?;
            return Ok(ChainSyncProgress::NoChain(pin_scope));
        }
        if self.pages.is_none()
            && let Some(start) = &self.target.starting_chain
            && let Ok(prep) = self.prepare(deps.storage, deps.env.api_origin)
            && !chain_matches_in_scope(deps.exec, &prep.pin_scope, &self.target.user_id, start)
        {
            self.target.starting_chain =
                trusted_user_chain_in_scope(deps.exec, &prep.pin_scope, &self.target.user_id)
                    .cloned();
        }
        let (prep, pages) = match self.fetch(deps.storage, deps.env.api_origin, incoming)? {
            VerifiedReadProgress::Get(path) => return get_chain_request(deps, &path),
            VerifiedReadProgress::Done(fetched) => fetched,
        };
        if let Some(start) = &self.target.starting_chain
            && !chain_matches_in_scope(deps.exec, &prep.pin_scope, &self.target.user_id, start)
            && self.restarts < MAX_VERIFIED_READ_RESTARTS
        {
            self.target.starting_chain =
                trusted_user_chain_in_scope(deps.exec, &prep.pin_scope, &self.target.user_id)
                    .cloned();
            self.restarts += 1;
            let fresh = self.prepare(deps.storage, deps.env.api_origin)?;
            let path = self.begin(fresh);
            return get_chain_request(deps, &path);
        }
        if pages.links.is_empty() && self.target.starting_chain.is_none() {
            refuse_no_chain(&prep)?;
            return Ok(ChainSyncProgress::NoChain(prep.pin_scope));
        }
        let pin_scope = prep.pin_scope.clone();
        let verified = self.verify(
            deps.storage,
            deps.env.api_origin,
            deps.env.now_iso,
            prep,
            pages,
        );
        // The server was asked after this device had verified what the checkpoint says.
        let synced = verified.map_err(if self.is_overtaken {
            as_certain_contradiction
        } else {
            as_contradiction
        })?;
        deps.exec.note_trust_commit();
        match pin_scope {
            PinScope::Org(org_id) => deps.exec.register_org_synced_user_chain(
                &org_id,
                &self.target.root_signing_public_key,
                &synced,
            )?,
            PinScope::Global => deps
                .exec
                .register_synced_user_chain(&self.target.root_signing_public_key, &synced)?,
        }
        Ok(ChainSyncProgress::Synced(Box::new(synced)))
    }

    /// Whether the server says that it has no chain for the user. That is refused if this
    /// device has verified one.
    fn has_no_chain(&self, incoming: Option<&Result<Value, SyncError>>) -> Result<bool, SyncError> {
        if let Some(Err(SyncError::HttpStatus(http))) = incoming
            && http.status == 404
            && let Some((prep, pager)) = &self.pages
            && pager.is_at_first_page()
        {
            refuse_no_chain(prep)?;
            return Ok(true);
        }
        Ok(false)
    }

    /// Reads the pages, again if the checkpoint they must extend moved meanwhile.
    fn fetch<S: StoragePort + ?Sized>(
        &mut self,
        storage: &mut S,
        api_origin: &str,
        incoming: Option<Result<Value, SyncError>>,
    ) -> Result<VerifiedReadProgress<(PreparedDeviceChainSync, FetchedDeviceChainPages)>, SyncError>
    {
        let Some((prep, mut pager)) = self.pages.take() else {
            let prep = self.prepare(storage, api_origin)?;
            return Ok(VerifiedReadProgress::Get(self.begin(prep)));
        };
        let response = take_read_response(incoming)?;
        if !pager.add_page(DeviceChainPageWire::from_wire(&response))? {
            let path = pager.path();
            self.pages = Some((prep, pager));
            return Ok(VerifiedReadProgress::Get(path));
        }
        let current = self.prepare(storage, api_origin)?;
        let scope_changed = current.pin_scope != prep.pin_scope;
        self.is_overtaken =
            !same_chain_checkpoint(current.stored_cp.as_ref(), prep.stored_cp.as_ref());
        if (self.is_overtaken || (scope_changed && self.target.starting_chain.is_some()))
            && self.restarts < MAX_VERIFIED_READ_RESTARTS
        {
            if scope_changed {
                self.target.starting_chain = None;
            }
            self.restarts += 1;
            let next = if scope_changed {
                self.prepare(storage, api_origin)?
            } else {
                current
            };
            return Ok(VerifiedReadProgress::Get(self.begin(next)));
        }
        Ok(VerifiedReadProgress::Done((current, pager.fetched)))
    }

    /// Verifies the pages and moves the user's checkpoint to their head.
    fn verify<S: StoragePort + ?Sized>(
        &self,
        storage: &mut S,
        api_origin: &str,
        now_iso: &str,
        prep: PreparedDeviceChainSync,
        pages: FetchedDeviceChainPages,
    ) -> Result<SyncedUserDeviceChain, SyncError> {
        finalize_device_chain_sync(
            storage,
            api_origin,
            SyncUserDeviceChainParams {
                user_id: &self.target.user_id,
                root_signing_public_key: &self.target.root_signing_public_key,
                root_recovery_public_key: &self.target.root_recovery_public_key,
                starting_chain: self.target.starting_chain.clone(),
                now_iso,
            },
            prep,
            pages,
        )
    }
}

impl VerifiedReadStep for DeviceChainSyncStep {
    type Output = SyncedUserDeviceChain;

    fn step_with_tape<S: StoragePort + ?Sized>(
        &mut self,
        storage: &mut S,
        call: VerifiedReadCall<'_>,
    ) -> Result<VerifiedReadProgress<Self::Output>, SyncError> {
        let _ = self.has_no_chain(call.incoming.as_ref())?;
        match self.fetch(storage, call.api_origin, call.incoming)? {
            VerifiedReadProgress::Get(path) => Ok(VerifiedReadProgress::Get(path)),
            VerifiedReadProgress::Done((prep, pages)) => self
                .verify(storage, call.api_origin, call.now_iso, prep, pages)
                .map(VerifiedReadProgress::Done),
        }
    }
}
