//! Resumable verified device-chain snapshot read behind
//! [`super::device_chain_read::fetch_optional_verified_device_chain`].

use serde_json::Value;
use tearleads_client::ports::StoragePort;
use tearleads_client::repos::RepoError;
use tearleads_client::repos::identity_pins::{
    UserDeviceChainCheckpoint, advance_user_device_chain_checkpoint, device_chain_scope,
    get_user_device_chain_checkpoint, is_device_chain_scope,
};
use tearleads_core::hash::sha256_bytes;

use super::device_chain_pins::{
    RootPinPolicy, self_pin_root_identity, verify_against_stored_checkpoint,
    verify_root_identity_pin, verify_server_head_agreement,
};
use super::device_chain_read::{
    VerifiedDeviceChainSnapshot, build_verified_snapshot, verify_device_chain_links,
};
use crate::sync::device_chain::FetchedDeviceChainPages;
use crate::sync::device_chain_step::{DeviceChainPager, same_chain_checkpoint};
use crate::sync::verified_read::{
    MAX_VERIFIED_READ_RESTARTS, VerifiedReadProgress, VerifiedReadStep, as_contradiction,
    take_read_response,
};
use crate::sync::vouched_users::of_devices;
use crate::sync::{SyncError, f64_to_u64, hex_lower, validate_path_segment};

/// Reads and verifies a user's whole device chain, then advances its checkpoint.
/// Finishes with `None` when the user has not committed a genesis state.
pub struct DeviceChainReadStep {
    user_id: String,
    root_signing_public_key: Vec<u8>,
    root_recovery_public_key: Vec<u8>,
    root_signing_fp: String,
    root_recovery_fp: String,
    pin_policy: RootPinPolicy,
    persist_checkpoint: bool,
    self_pin: bool,
    pages: Option<(Option<UserDeviceChainCheckpoint>, DeviceChainPager)>,
    restarts: u8,
}

impl std::fmt::Debug for DeviceChainReadStep {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("DeviceChainReadStep")
            .field("user_id", &self.user_id)
            .field("restarts", &self.restarts)
            .finish_non_exhaustive()
    }
}

/// What to record of `err`, the end of a read of the devices of `user_id`, if the server
/// showed a second history of them, or none although this device has verified one. The read
/// itself reports that as a storage error.
pub(super) fn false_history_of(user_id: &str, err: &SyncError) -> Option<SyncError> {
    match err {
        SyncError::Repo(
            shown @ (RepoError::EquivocationDetected { scope, .. }
            | RepoError::RollbackDetected {
                scope,
                candidate_version: 0,
                ..
            }),
        ) if is_device_chain_scope(scope) => {
            let refusal = as_contradiction(shown.clone().into());
            Some(of_devices(user_id, refusal))
        }
        _ => None,
    }
}

impl DeviceChainReadStep {
    /// Reads the chain of a user whose root identity is already pinned.
    #[must_use]
    pub fn pinned(
        user_id: &str,
        root_signing_public_key: &[u8],
        root_recovery_public_key: &[u8],
    ) -> Self {
        Self::new(
            user_id,
            root_signing_public_key,
            root_recovery_public_key,
            RootPinPolicy::RequirePinned,
            true,
        )
    }

    /// Reads the caller's own chain, and pins the caller's root identity along
    /// with the result if it is not pinned yet.
    #[must_use]
    pub fn self_pinning(
        user_id: &str,
        root_signing_public_key: &[u8],
        root_recovery_public_key: &[u8],
    ) -> Self {
        let mut read = Self::new(
            user_id,
            root_signing_public_key,
            root_recovery_public_key,
            RootPinPolicy::AllowUnpinnedForPairing,
            true,
        );
        read.self_pin = true;
        read
    }

    pub(super) fn new(
        user_id: &str,
        root_signing_public_key: &[u8],
        root_recovery_public_key: &[u8],
        pin_policy: RootPinPolicy,
        persist_checkpoint: bool,
    ) -> Self {
        Self {
            user_id: user_id.to_owned(),
            root_signing_public_key: root_signing_public_key.to_vec(),
            root_recovery_public_key: root_recovery_public_key.to_vec(),
            root_signing_fp: hex_lower(&sha256_bytes(root_signing_public_key)),
            root_recovery_fp: hex_lower(&sha256_bytes(root_recovery_public_key)),
            pin_policy,
            persist_checkpoint,
            self_pin: false,
            pages: None,
            restarts: 0,
        }
    }

    /// What to record of `err`, the end of this read, if the server showed a second history
    /// of the user's devices, or withheld the one that this device has verified.
    #[must_use]
    pub fn false_history(&self, err: &SyncError) -> Option<SyncError> {
        false_history_of(&self.user_id, err)
    }

    /// The error if the server shows no devices, although this device has verified some.
    fn withheld(&self, api_origin: &str, verified: &UserDeviceChainCheckpoint) -> SyncError {
        SyncError::Repo(RepoError::RollbackDetected {
            scope: device_chain_scope(api_origin, &self.user_id),
            stored_version: verified.version,
            candidate_version: 0,
        })
    }

    fn load_checkpoint<S: StoragePort + ?Sized>(
        &self,
        storage: &mut S,
        api_origin: &str,
    ) -> Result<Option<UserDeviceChainCheckpoint>, SyncError> {
        Ok(get_user_device_chain_checkpoint(
            storage,
            api_origin,
            &self.user_id,
            &self.root_signing_fp,
            &self.root_recovery_fp,
        )?)
    }

    fn begin(&mut self, checkpoint: Option<UserDeviceChainCheckpoint>) -> String {
        let pager = DeviceChainPager::new(&self.user_id, 0);
        let path = pager.path();
        self.pages = Some((checkpoint, pager));
        path
    }

    fn verify_and_commit<S: StoragePort + ?Sized>(
        &self,
        storage: &mut S,
        api_origin: &str,
        now_iso: &str,
        checkpoint: Option<&UserDeviceChainCheckpoint>,
        fetched: &FetchedDeviceChainPages,
    ) -> Result<Option<VerifiedDeviceChainSnapshot>, SyncError> {
        if fetched.links.is_empty() {
            if let Some(verified) = checkpoint {
                return Err(self.withheld(api_origin, verified));
            }
            if fetched.server_head_version.is_some() || fetched.server_head_hash.is_some() {
                return Err(SyncError::protocol(
                    "device-states returned non-null head with empty links array",
                ));
            }
            return Ok(None);
        }
        let advance = verify_device_chain_links(
            &self.user_id,
            &self.root_signing_public_key,
            &self.root_recovery_public_key,
            &fetched.links,
        )?;
        let head_state = advance.head.clone().ok_or_else(|| {
            SyncError::protocol("verified non-empty device chain missing head state")
        })?;
        let head_hash = advance
            .state_hashes
            .last()
            .map(|h| hex_lower(h))
            .ok_or_else(|| SyncError::protocol("verified chain missing head state hash"))?;
        let head_version = f64_to_u64(head_state.version)?;
        let head_version_sql = i64::try_from(head_version)
            .map_err(|_| SyncError::protocol("device chain head version exceeds i64"))?;
        verify_server_head_agreement(
            fetched.server_head_version,
            fetched.server_head_hash.as_deref(),
            head_version,
            &head_hash,
        )?;
        verify_against_stored_checkpoint(
            api_origin,
            &self.user_id,
            checkpoint,
            head_version_sql,
            &advance.state_hashes,
        )?;
        let candidate = UserDeviceChainCheckpoint {
            identity_trust_domain: api_origin.to_owned(),
            user_id: self.user_id.clone(),
            root_signing_key_fingerprint: self.root_signing_fp.clone(),
            root_recovery_key_fingerprint: self.root_recovery_fp.clone(),
            version: head_version_sql,
            state_hash: head_hash,
            updated_at: now_iso.to_owned(),
        };
        let mut snapshot = build_verified_snapshot(&self.user_id, head_state, &advance, candidate)?;
        if self.persist_checkpoint {
            snapshot.checkpoint =
                advance_user_device_chain_checkpoint(storage, &snapshot.checkpoint)?;
        }
        Ok(Some(snapshot))
    }
}

fn check_head_user(resp: &Value, user_id: &str) -> Result<(), SyncError> {
    match resp
        .get("head")
        .and_then(|head| head.get("userId"))
        .and_then(Value::as_str)
    {
        Some(head_uid) if head_uid != user_id => Err(SyncError::Protocol(format!(
            "device-states server head userId {head_uid} disagreed with requested {user_id}"
        ))),
        _ => Ok(()),
    }
}

impl VerifiedReadStep for DeviceChainReadStep {
    type Output = Option<VerifiedDeviceChainSnapshot>;

    fn step<S: StoragePort + ?Sized>(
        &mut self,
        storage: &mut S,
        api_origin: &str,
        now_iso: &str,
        incoming: Option<Result<Value, SyncError>>,
    ) -> Result<VerifiedReadProgress<Self::Output>, SyncError> {
        let Some((checkpoint, mut pager)) = self.pages.take() else {
            validate_path_segment(&self.user_id, "userId")?;
            verify_root_identity_pin(
                storage,
                api_origin,
                &self.user_id,
                &self.root_signing_fp,
                &self.root_recovery_fp,
                self.pin_policy,
            )?;
            let checkpoint = self.load_checkpoint(storage, api_origin)?;
            return Ok(VerifiedReadProgress::Get(self.begin(checkpoint)));
        };
        if let Some(Err(SyncError::HttpStatus { status: 404, .. })) = incoming
            && let Some(verified) = &checkpoint
            && pager.is_at_first_page()
        {
            return Err(self.withheld(api_origin, verified));
        }
        let resp = take_read_response(incoming)?;
        check_head_user(&resp, &self.user_id)?;
        if !pager.add_page(&resp)? {
            let path = pager.path();
            self.pages = Some((checkpoint, pager));
            return Ok(VerifiedReadProgress::Get(path));
        }
        let current = self.load_checkpoint(storage, api_origin)?;
        if !same_chain_checkpoint(current.as_ref(), checkpoint.as_ref())
            && self.restarts < MAX_VERIFIED_READ_RESTARTS
        {
            self.restarts += 1;
            return Ok(VerifiedReadProgress::Get(self.begin(current)));
        }
        if self.self_pin {
            let _ = self_pin_root_identity(
                storage,
                api_origin,
                &self.user_id,
                &self.root_signing_public_key,
                &self.root_recovery_public_key,
                now_iso,
            )?;
        }
        self.verify_and_commit(
            storage,
            api_origin,
            now_iso,
            current.as_ref(),
            &pager.fetched,
        )
        .map(VerifiedReadProgress::Done)
    }
}
