//! One operation's use of [`super::roster_vouching`], for one or more members.

use std::sync::Arc;

use tearleads_client::ports::{ClockPort, HttpPort, StoragePort};
use tearleads_client::repos::identity_pins::{
    IdentityPinProvenance, get_trusted_user_identity_pin,
};
use tearleads_client::repos::incidents::{SecurityIncidentWrite, append_security_incident};
use tearleads_core::keying::KeyingRefusalKind;

use super::http::AdminHttpClient;
use super::roster_vouching::{
    RosterRecipientAdmission, VerifyRosterRecipientInput, verify_roster_vouched_inner,
};
use super::roster_vouching_cache::StagedAdmissionCache;
use super::roster_vouching_history::VerifiedMembersHistory;
use crate::sync::SyncError;
use crate::sync::device_chain::SyncedUserDeviceChain;
use crate::sync::device_chain_history::{StagedVerifiedDeviceChain, chain_history_from_genesis};
use crate::sync::verified_read::ask_again_if_older;

/// Reads the signed `Members` history once, however many members it vouches for.
#[derive(Debug, Clone)]
pub(super) struct RosterVouching {
    cache: StagedAdmissionCache,
    members: Option<Arc<VerifiedMembersHistory>>,
}

impl RosterVouching {
    pub(super) fn new(api_origin: &str, organization_id: &str, now_iso: &str) -> Self {
        Self {
            cache: StagedAdmissionCache::new(
                api_origin.to_owned(),
                organization_id.to_owned(),
                now_iso.to_owned(),
            ),
            members: None,
        }
    }

    /// Spares the read of a chain that the caller just read from the first link on.
    pub(super) fn know_chain(
        &mut self,
        user_id: &str,
        synced: &SyncedUserDeviceChain,
    ) -> Result<(), SyncError> {
        let chain = StagedVerifiedDeviceChain {
            history: chain_history_from_genesis(&synced.chain, &synced.advance)?,
            chain: synced.chain.clone(),
            advance: synced.advance.clone(),
        };
        self.cache.know_chain(user_id, chain);
        Ok(())
    }

    /// See [`super::roster_vouching::verify_roster_vouched_recipient`].
    pub(super) fn verify<S, H, K>(
        &mut self,
        storage: &mut S,
        client: &mut AdminHttpClient<'_, H, K>,
        input: &VerifyRosterRecipientInput<'_>,
    ) -> Result<RosterRecipientAdmission, SyncError>
    where
        S: StoragePort + ?Sized,
        H: HttpPort + ?Sized,
        K: ClockPort + ?Sized,
    {
        if let Some(pin) =
            get_trusted_user_identity_pin(storage, self.cache.api_origin(), input.user_id)?
            && pin.provenance >= IdentityPinProvenance::Link
        {
            return Ok(RosterRecipientAdmission::Verified { pin });
        }
        let result = ask_again_if_older(|| {
            verify_roster_vouched_inner(storage, client, &mut self.cache, &mut self.members, input)
        });
        if !matches!(result, Ok(RosterRecipientAdmission::RosterVouched { .. })) {
            self.cache.forget_staged();
        }
        if let Err(err) = &result {
            record_refused_user(
                storage,
                self.cache.api_origin(),
                input.operation,
                input.organization_id,
                input.user_id,
                err,
                input.now_iso,
            );
        }
        result
    }
}

/// Records keys or signatures that were refused for a user as a security incident.
pub(super) fn record_refused_user<S: StoragePort + ?Sized>(
    storage: &mut S,
    api_origin: &str,
    operation: &str,
    organization_id: &str,
    user_id: &str,
    err: &SyncError,
    now_iso: &str,
) {
    let code = match err {
        SyncError::Keying(refusal) => match refusal.kind {
            KeyingRefusalKind::Verification(code) => code.as_str(),
            KeyingRefusalKind::PrincipalPolicyValidation(code) => code.as_str(),
            KeyingRefusalKind::Error => "keying_error",
        },
        SyncError::Crypto(_) => "crypto_verification_failed",
        _ => return,
    };
    let _ = append_security_incident(
        storage,
        &SecurityIncidentWrite {
            trust_domain: Some(api_origin.to_owned()),
            code: code.to_owned(),
            operation: operation.to_owned(),
            object_kind: "user".to_owned(),
            object_id: Some(user_id.to_owned()),
            organization_id: Some(organization_id.to_owned()),
            evidence_hashes: tearleads_core::canonical::StringMap::new(),
            detected_at: now_iso.to_owned(),
            last_detected_at: now_iso.to_owned(),
            occurrence_count: 1,
        },
    );
}
