//! Durable write-ahead journal for principal policy mutations persisted in
//! `principal_mutation_journal` with fail-closed recovery, explicit
//! abandonment, and unreadable-record discard.

use serde_json::Value;
use tearleads_client::ports::{ClockPort, HttpPort, RngPort, StoragePort};
use tearleads_client::repos::principal_policy::{
    claim_principal_mutation_journal, clear_principal_mutation_journal,
    get_principal_mutation_journal,
};
use tearleads_core::canonical::canonicalize_json;
use tearleads_core::hash::sha256_bytes;
use tearleads_core::keying::{KeyingRefusal, KeyingRefusalKind, KeyingVerificationCode};

use super::http::AdminHttpClient;
pub use super::policy_journal_codec::{
    OperationReceiptResponseWire, assert_authored_principal_operation_receipt,
    open_principal_mutation, principal_mutation_journal_record_id,
    principal_mutation_journal_scope_id, seal_principal_mutation,
};
use super::wire::push_query_param;
use crate::sync::{SyncError, hex_lower, validate_path_segment};

/// Optional device signer binding within a [`PrincipalMutationJournalScope`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DeviceSignerScope {
    /// Device UUID.
    pub device_id: String,
    /// Lowercase SHA-256 hex fingerprint of the device's signing key.
    pub fingerprint: String,
}

/// Identity and organization scope isolating one `principal_mutation_journal` lane.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PrincipalMutationJournalScope {
    /// Canonical deployment trust domain.
    pub identity_trust_domain: String,
    /// Target organization UUID.
    pub organization_id: String,
    /// Authenticated actor user UUID.
    pub user_id: String,
    /// Lowercase SHA-256 hex fingerprint of the user's root signing public key.
    pub signing_fingerprint: String,
    /// Optional enrolled device signer bound to this scope.
    pub device_signer: Option<DeviceSignerScope>,
}

/// Complete authored principal policy operation sealed in the write-ahead journal.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum AuthoredPrincipalMutation {
    /// `PUT /organizations/{org}/groups/{group_id}/policy-commit`.
    Compound {
        /// Primary target group UUID.
        group_id: String,
        /// Signed `CommitOrganizationGroupPolicyRequest` JSON.
        request: Value,
    },
    /// `POST /organizations/{org}/groups`.
    GroupCreate {
        /// Fresh group UUID.
        group_id: String,
        /// Signed `CreateOrganizationGroupWithPolicyRequest` JSON.
        request: Value,
    },
    /// `DELETE /organizations/{org}/groups/{group_id}`.
    GroupDelete {
        /// Deleted group UUID.
        group_id: String,
        /// Signed `DeleteOrganizationGroupRequest` JSON.
        request: Value,
    },
}

impl AuthoredPrincipalMutation {
    /// The signed request that this submits.
    #[must_use]
    pub const fn request(&self) -> &Value {
        match self {
            Self::Compound { request, .. }
            | Self::GroupCreate { request, .. }
            | Self::GroupDelete { request, .. } => request,
        }
    }

    /// Serializes to wire journal tuple `{ kind, groupId, request }`.
    #[must_use]
    pub fn to_json(&self) -> Value {
        match self {
            Self::Compound { group_id, request } => crate::json_obj! {
                "kind": "compound",
                "groupId": group_id,
                "request": request,
            },
            Self::GroupCreate { group_id, request } => crate::json_obj! {
                "kind": "group-create",
                "groupId": group_id,
                "request": request,
            },
            Self::GroupDelete { group_id, request } => crate::json_obj! {
                "kind": "group-delete",
                "groupId": group_id,
                "request": request,
            },
        }
    }
}

/// Reason a persisted journal entry could not be opened.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum UnreadableJournalReason {
    /// Scope, org, key fingerprint, or ML-DSA-87 signature authentication failed.
    Authentication,
    /// Signature held, but the serialized JSON payload failed structural validation.
    Format,
}

/// Result of inspecting a pending journal row via [`read_journaled_principal_mutation`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum JournalReadResult {
    /// No pending journal entry exists for this scope.
    Empty,
    /// Authenticated authored mutation awaiting recovery or abandonment.
    Pending(AuthoredPrincipalMutation),
    /// Row exists but failed authentication or shape validation; discard requires `record_id`.
    Unreadable {
        /// Deterministic SHA-256 base64 identifier of the exact unreadable bytes.
        record_id: String,
        /// Why opening failed.
        reason: UnreadableJournalReason,
    },
}

/// Outcome of [`submit_journaled_principal_mutation`].
#[derive(Debug)]
pub enum JournalSubmitOutcome {
    /// Server committed the mutation, receipt verified, and journal cleared.
    Committed {
        /// Verified server JSON response.
        response: Value,
    },
    /// Server certified the initial submission did not commit (400/401/402/403/409
    /// or 503 with `principal_history_preparation_unavailable` + `committed: false`);
    /// journal was safely cleared.
    InitialRefusal {
        /// Underlying server refusal.
        error: SyncError,
    },
    /// Outcome could not be established; signed journal entry is RETAINED fail-closed.
    OutcomeUnknown {
        /// Underlying failure reason.
        error: SyncError,
    },
}

/// Outcome of [`recover_journaled_principal_mutation`].
#[derive(Debug)]
pub enum JournalRecoveryOutcome {
    /// No pending mutation existed in this scope.
    NothingPending,
    /// Saved mutation replayed cleanly, receipt verified, and journal cleared.
    Recovered {
        /// Authenticated mutation that was replayed.
        mutation: AuthoredPrincipalMutation,
        /// Verified server JSON response.
        response: Value,
    },
    /// Replay could not verify completion; journal entry remains RETAINED fail-closed.
    OutcomeUnknown {
        /// Underlying failure reason.
        error: SyncError,
    },
}

/// ML-DSA-87 signing keypair used to seal and authenticate a journaled mutation.
#[derive(Clone, Copy)]
pub struct JournalSigningKeypair<'a> {
    /// ML-DSA-87 public verification key matching `scope.signing_fingerprint`.
    pub public_key: &'a [u8],
    /// ML-DSA-87 secret signing key.
    pub secret_key: &'a [u8],
}

impl std::fmt::Debug for JournalSigningKeypair<'_> {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("JournalSigningKeypair")
            .field("public_key_len", &self.public_key.len())
            .field("secret_key_len", &self.secret_key.len())
            .finish()
    }
}

/// Durably claims `mutation` in `principal_mutation_journal` BEFORE sending any
/// HTTP request, verifies the server's commit receipt, and clears the journal
/// ONLY on verified commit or certified initial refusal.
///
/// # Errors
/// Returns [`SyncError`] if sealing fails or claiming conflicts with an
/// already-pending journal entry (`RepoError::Conflict`).
pub fn submit_journaled_principal_mutation<S, H, K, R>(
    storage: &mut S,
    client: &mut AdminHttpClient<'_, H, K>,
    rng: &mut R,
    scope: &PrincipalMutationJournalScope,
    mutation: &AuthoredPrincipalMutation,
    signing_keys: JournalSigningKeypair<'_>,
    read_model_cursor: Option<&str>,
) -> Result<JournalSubmitOutcome, SyncError>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
    R: RngPort + ?Sized,
{
    let row = seal_principal_mutation(
        rng,
        scope,
        mutation,
        signing_keys.public_key,
        signing_keys.secret_key,
    )?;
    claim_principal_mutation_journal(storage, &row)?;
    let opened = open_principal_mutation(scope, &row, signing_keys.public_key)?;
    match dispatch_mutation_http(
        storage,
        client,
        &scope.organization_id,
        &opened,
        read_model_cursor,
    ) {
        Ok(resp) => {
            if let Err(err) = assert_authored_principal_operation_receipt(
                &opened,
                OperationReceiptResponseWire::from_wire(&resp),
            ) {
                return Ok(JournalSubmitOutcome::OutcomeUnknown { error: err });
            }
            let _ = clear_principal_mutation_journal(storage, &row)?;
            Ok(JournalSubmitOutcome::Committed { response: resp })
        }
        Err(err) if is_known_initial_refusal(&err) => {
            let _ = clear_principal_mutation_journal(storage, &row)?;
            Ok(JournalSubmitOutcome::InitialRefusal { error: err })
        }
        Err(err) => Ok(JournalSubmitOutcome::OutcomeUnknown { error: err }),
    }
}

/// Replays an existing pending mutation from `principal_mutation_journal` using
/// ONLY the authenticated saved bytes. Never clears the journal on any refusal
/// during recovery; clears ONLY on verified 200 receipt. A refusal does not say
/// whether an earlier request was committed, and
/// [`settle_refused_change`](super::policy_journal_settlement::settle_refused_change) does.
///
/// # Errors
/// Returns [`SyncError`] if storage read or signature authentication fails.
pub fn recover_journaled_principal_mutation<S, H, K>(
    storage: &mut S,
    client: &mut AdminHttpClient<'_, H, K>,
    scope: &PrincipalMutationJournalScope,
    signing_public_key: &[u8],
    read_model_cursor: Option<&str>,
) -> Result<JournalRecoveryOutcome, SyncError>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
{
    let scope_id = principal_mutation_journal_scope_id(scope)?;
    let Some(row) = get_principal_mutation_journal(storage, &scope_id)? else {
        return Ok(JournalRecoveryOutcome::NothingPending);
    };
    let mutation = open_principal_mutation(scope, &row, signing_public_key)?;
    match dispatch_mutation_http(
        storage,
        client,
        &scope.organization_id,
        &mutation,
        read_model_cursor,
    ) {
        Ok(resp) => {
            if let Err(err) = assert_authored_principal_operation_receipt(
                &mutation,
                OperationReceiptResponseWire::from_wire(&resp),
            ) {
                return Ok(JournalRecoveryOutcome::OutcomeUnknown { error: err });
            }
            let _ = clear_principal_mutation_journal(storage, &row)?;
            Ok(JournalRecoveryOutcome::Recovered {
                mutation,
                response: resp,
            })
        }
        Err(err) => Ok(JournalRecoveryOutcome::OutcomeUnknown { error: err }),
    }
}

/// Inspects any pending journal row for `scope` without submitting or clearing it.
///
/// Refuses with [`KeyingVerificationCode::SignerMismatch`] if `signing_public_key`
/// does not match `scope.signing_fingerprint`, preventing a caller with the wrong
/// key from misclassifying an authentic pending mutation as unreadable.
///
/// # Errors
/// Returns [`SyncError`] on invalid scope, caller key mismatch, or storage error.
pub fn read_journaled_principal_mutation<S: StoragePort + ?Sized>(
    storage: &mut S,
    scope: &PrincipalMutationJournalScope,
    signing_public_key: &[u8],
) -> Result<JournalReadResult, SyncError> {
    assert_key_matches_scope(scope, signing_public_key)?;
    let scope_id = principal_mutation_journal_scope_id(scope)?;
    let Some(row) = get_principal_mutation_journal(storage, &scope_id)? else {
        return Ok(JournalReadResult::Empty);
    };
    match open_principal_mutation(scope, &row, signing_public_key) {
        Ok(mutation) => Ok(JournalReadResult::Pending(mutation)),
        Err(SyncError::Keying(refusal)) => {
            let reason = match refusal.kind {
                KeyingRefusalKind::Verification(KeyingVerificationCode::InvalidShape) => {
                    UnreadableJournalReason::Format
                }
                _ => UnreadableJournalReason::Authentication,
            };
            let record_id = principal_mutation_journal_record_id(&row)?;
            Ok(JournalReadResult::Unreadable { record_id, reason })
        }
        Err(err) => Err(err),
    }
}

/// Explicitly abandons an authenticated pending mutation after acknowledgement
/// of its unknown outcome, using exact canonical-JSON CAS.
///
/// # Errors
/// Returns [`SyncError`] if `acknowledge_unknown_outcome` is `false`, auth fails,
/// or the pending mutation changed since inspection.
pub fn abandon_journaled_principal_mutation<S: StoragePort + ?Sized>(
    storage: &mut S,
    scope: &PrincipalMutationJournalScope,
    signing_public_key: &[u8],
    expected_mutation: &AuthoredPrincipalMutation,
    acknowledge_unknown_outcome: bool,
) -> Result<bool, SyncError> {
    if !acknowledge_unknown_outcome {
        return Err(SyncError::protocol(
            "abandoning authored work requires acknowledging its unknown outcome",
        ));
    }
    let expected_raw = serde_json::to_string(&expected_mutation.to_json())
        .map_err(|e| SyncError::Protocol(format!("failed to serialize expected mutation: {e}")))?;
    let expected_canon = canonicalize_json(&expected_raw).map_err(|e| {
        SyncError::Protocol(format!("failed to canonicalize expected mutation: {e}"))
    })?;
    let scope_id = principal_mutation_journal_scope_id(scope)?;
    let Some(row) = get_principal_mutation_journal(storage, &scope_id)? else {
        return Ok(false);
    };
    let opened = open_principal_mutation(scope, &row, signing_public_key)?;
    let saved_raw = serde_json::to_string(&opened.to_json())
        .map_err(|e| SyncError::Protocol(format!("failed to serialize saved mutation: {e}")))?;
    let saved_canon = canonicalize_json(&saved_raw)
        .map_err(|e| SyncError::Protocol(format!("failed to canonicalize saved mutation: {e}")))?;
    if saved_canon != expected_canon {
        return Err(SyncError::protocol(
            "pending principal mutation changed after inspection",
        ));
    }
    if !clear_principal_mutation_journal(storage, &row)? {
        return Err(SyncError::protocol(
            "pending principal mutation changed during abandonment",
        ));
    }
    Ok(true)
}

/// Explicitly discards an unreadable journal entry whose exact raw bytes match
/// `expected_record_id`, refusing if `signing_public_key` does not match
/// `scope.signing_fingerprint` or if the entry is actually readable with that key.
///
/// # Errors
/// Returns [`SyncError`] if `acknowledge_unknown_outcome` is `false`,
/// `signing_public_key` does not match `scope.signing_fingerprint`, `record_id`
/// changed, the entry is readable, or CAS clear fails.
pub fn discard_unreadable_journaled_principal_mutation<S: StoragePort + ?Sized>(
    storage: &mut S,
    scope: &PrincipalMutationJournalScope,
    signing_public_key: &[u8],
    expected_record_id: &str,
    acknowledge_unknown_outcome: bool,
) -> Result<bool, SyncError> {
    if !acknowledge_unknown_outcome {
        return Err(SyncError::protocol(
            "discarding unreadable work requires acknowledging its unknown outcome",
        ));
    }
    assert_key_matches_scope(scope, signing_public_key)?;
    let scope_id = principal_mutation_journal_scope_id(scope)?;
    let Some(row) = get_principal_mutation_journal(storage, &scope_id)? else {
        return Ok(false);
    };
    if principal_mutation_journal_record_id(&row)? != expected_record_id {
        return Err(SyncError::protocol(
            "unreadable principal mutation changed after inspection",
        ));
    }
    if open_principal_mutation(scope, &row, signing_public_key).is_ok() {
        return Err(SyncError::protocol(
            "readable principal mutations require ordinary abandonment",
        ));
    }
    if !clear_principal_mutation_journal(storage, &row)? {
        return Err(SyncError::protocol(
            "unreadable principal mutation changed during discard",
        ));
    }
    Ok(true)
}

fn assert_key_matches_scope(
    scope: &PrincipalMutationJournalScope,
    signing_public_key: &[u8],
) -> Result<(), SyncError> {
    if hex_lower(&sha256_bytes(signing_public_key)) != scope.signing_fingerprint {
        return Err(SyncError::Keying(KeyingRefusal::verification(
            KeyingVerificationCode::SignerMismatch,
            "signing_public_key does not match principal mutation journal scope.signing_fingerprint",
        )));
    }
    Ok(())
}

fn dispatch_mutation_http<S: StoragePort + ?Sized, H: HttpPort + ?Sized, K: ClockPort + ?Sized>(
    storage: &mut S,
    client: &mut AdminHttpClient<'_, H, K>,
    organization_id: &str,
    mutation: &AuthoredPrincipalMutation,
    read_model_cursor: Option<&str>,
) -> Result<Value, SyncError> {
    validate_path_segment(organization_id, "organizationId")?;
    match mutation {
        AuthoredPrincipalMutation::Compound { group_id, request } => {
            validate_path_segment(group_id, "groupId")?;
            let mut path =
                format!("/organizations/{organization_id}/groups/{group_id}/policy-commit");
            if let Some(cursor) = read_model_cursor {
                push_query_param(&mut path, "readModelCursor", cursor);
            }
            client.put_json_verified(storage, &path, Some(request), true)
        }
        AuthoredPrincipalMutation::GroupCreate { request, .. } => {
            let mut path = format!("/organizations/{organization_id}/groups");
            if let Some(cursor) = read_model_cursor {
                push_query_param(&mut path, "readModelCursor", cursor);
            }
            client.post_json_verified(storage, &path, Some(request), true)
        }
        AuthoredPrincipalMutation::GroupDelete { group_id, request } => {
            // `DELETE /organizations/{id}/groups/{groupId}` has no `readModelCursor`
            // query parameter in the OpenAPI contract (`deleteOrganizationGroupOperation`).
            validate_path_segment(group_id, "groupId")?;
            let path = format!("/organizations/{organization_id}/groups/{group_id}");
            client.delete_json_verified(storage, &path, Some(request), true)
        }
    }
}

/// Whether `status`, in answer to the first request for a change, says that it was not made.
/// Something between this device and the server may have answered with any other.
#[must_use]
pub const fn is_initial_refusal_status(status: u16) -> bool {
    matches!(status, 400 | 401 | 402 | 403 | 409)
}

pub(super) fn is_known_initial_refusal(err: &SyncError) -> bool {
    match err {
        #[cfg(feature = "billing")]
        SyncError::PaymentRequired(_) => true,
        SyncError::AccountDeleted(_)
        | SyncError::AccountSuspended(_)
        | SyncError::TwoFactorRequired(_) => true,
        SyncError::HttpStatus(http) if is_initial_refusal_status(http.status) => true,
        _ => err.proves_preparation_rollback(),
    }
}
