//! Seed-phrase identity recovery (`recoverWithSeedPhrase`): validates the 24-word
//! BIP-39 phrase, derives ephemeral root keys (zeroized on drop), authenticates
//! with the root key, enrolls a fresh device on the verified device chain, signs
//! in with the enrolled device key, persists the root pin + checkpoint + device
//! row atomically in one `SAVEPOINT`, and revokes the temporary root session.

use std::cell::Cell;

use tearleads_client::ports::{BulkCryptoPort, ClockPort, HttpPort, RngPort, StoragePort};
use tearleads_client::repos::device_enrollments::{
    DeviceEnrollmentStatus, UserDeviceEnrollment, save_user_device_enrollment,
};
use tearleads_client::repos::identity_pins::{
    UserDeviceChainCheckpoint, advance_user_device_chain_checkpoint,
};
use tearleads_client::repos::{RepoError, run_in_savepoint};
use tearleads_core::hash::sha256_bytes;
use tearleads_core::identity::{SeedPhraseError, derive_identity_key_pairs, read_seed_phrase};
use zeroize::Zeroizing;

use super::copy_zeroized_secrets;
use super::device_enrollment::{
    EnrollmentRowSpec, RootKeyMaterial, build_enrollment_row, self_pin_root_identity,
};
use super::device_keys::UserDeviceDescriptor;
use super::device_recovery_enroll::{RecoveryEnrollInput, enroll_recovered_device};
use crate::sync::SyncError;
use crate::sync::auth::{
    AuthenticateOptions, AuthenticatedSession, TwoFactorCredential, authenticate_with_signing_key,
};
use crate::sync::hex_lower;
use crate::sync::http::SyncHttpClient;

/// Options for [`recover_with_seed_phrase`].
#[derive(Default, Clone)]
pub struct SeedPhraseRecoveryOptions<'a> {
    /// Optional human-readable label sealed for the recovered device.
    pub label: Option<&'a str>,
    /// Optional OS/platform descriptor sealed for the recovered device.
    pub descriptor: Option<&'a UserDeviceDescriptor>,
    /// When `true`, revokes every other active device on the chain, opens a new
    /// key epoch, and durably marks `pending_personal_org_rotations` before commit.
    pub remove_other_devices: bool,
    /// Optional 2FA code for the root recovery sign-in.
    pub two_factor: Option<TwoFactorCredential<'a>>,
    /// Whether the server should issue a remembered 2FA device token.
    pub remember_device: bool,
    /// Optional previously issued remembered 2FA device token.
    pub two_factor_device_token: Option<&'a str>,
    /// Optional active root signing key fingerprint guard; refuses switching to a
    /// different account when already bound locally.
    pub expected_root_fingerprint: Option<&'a str>,
    /// Takes the user's id if the recovery finds that the device stored here was
    /// removed. The caller keeps that, also if the recovery then fails.
    pub found_removed: Option<&'a Cell<Option<String>>>,
}

impl std::fmt::Debug for SeedPhraseRecoveryOptions<'_> {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("SeedPhraseRecoveryOptions")
            .field("label", &self.label)
            .field("descriptor", &self.descriptor)
            .field("remove_other_devices", &self.remove_other_devices)
            .field("two_factor", &self.two_factor)
            .field("remember_device", &self.remember_device)
            .field(
                "two_factor_device_token",
                &self.two_factor_device_token.map(|_| "[REDACTED]"),
            )
            .field("expected_root_fingerprint", &self.expected_root_fingerprint)
            .finish_non_exhaustive()
    }
}

/// Successful recovery payload carried inside [`SeedPhraseRecoveryOutcome::Recovered`].
#[derive(Clone)]
pub struct RecoveredIdentityOutcome {
    /// Authenticated session signed by the newly enrolled device key.
    pub authenticated: AuthenticatedSession,
    /// Persisted `Enrolled` row in `user_device_enrollments`.
    pub enrollment: UserDeviceEnrollment,
    /// Verified device-chain head version (`>= 1`).
    pub chain_version: u32,
    /// Verified device-chain head state hash (64-hex).
    pub chain_state_hash: String,
    /// Active user key epoch (`>= 1`).
    pub key_epoch: u32,
    /// Count of prior active devices removed during recovery.
    pub removed_device_count: usize,
    /// Root ML-DSA-87 signing public key SHA-256 fingerprint.
    pub root_signing_key_fingerprint: String,
    /// Root ML-KEM-1024 recovery public key SHA-256 fingerprint.
    pub root_recovery_key_fingerprint: String,
    /// Recovered user key epoch secrets `1..=key_epoch` (oldest first).
    pub key_epoch_secrets: Vec<Zeroizing<[u8; 32]>>,
}

impl std::fmt::Debug for RecoveredIdentityOutcome {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("RecoveredIdentityOutcome")
            .field("user_id", &self.authenticated.session.user_id)
            .field("device_id", &self.enrollment.device_id)
            .field("chain_version", &self.chain_version)
            .field("chain_state_hash", &self.chain_state_hash)
            .field("key_epoch", &self.key_epoch)
            .field("removed_device_count", &self.removed_device_count)
            .field(
                "root_signing_key_fingerprint",
                &self.root_signing_key_fingerprint,
            )
            .field(
                "root_recovery_key_fingerprint",
                &self.root_recovery_key_fingerprint,
            )
            .field("epoch_count", &self.key_epoch_secrets.len())
            .finish()
    }
}

/// Outcome of [`recover_with_seed_phrase`].
#[derive(Clone)]
pub enum SeedPhraseRecoveryOutcome {
    /// Seed phrase failed BIP-39 word-count, wordlist, or checksum validation.
    InvalidSeedPhrase {
        /// Human-readable validation failure reason.
        reason: String,
    },
    /// Identity was recovered, device enrolled, and device-backed session established.
    Recovered(Box<RecoveredIdentityOutcome>),
}

impl std::fmt::Debug for SeedPhraseRecoveryOutcome {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::InvalidSeedPhrase { reason } => f
                .debug_struct("SeedPhraseRecoveryOutcome::InvalidSeedPhrase")
                .field("reason", reason)
                .finish(),
            Self::Recovered(rec) => f
                .debug_tuple("SeedPhraseRecoveryOutcome::Recovered")
                .field(rec)
                .finish(),
        }
    }
}

/// Recovers an existing account from its 24-word seed phrase, enrolls a fresh
/// device on the verified device chain (revoking other devices if requested),
/// authenticates with the enrolled device key, and atomically persists the root
/// pin, device-chain checkpoint, and `Enrolled` device row.
///
/// Ephemeral root private keys and seed-phrase entropy are held inside
/// [`Zeroizing`] containers and wiped before returning regardless of outcome.
///
/// # Errors
/// Returns [`SyncError`] on account mismatch, HTTP/2FA failure, device-chain
/// verification/equivocation failure, conflict exhaustion, or storage error.
#[inline(never)]
pub fn recover_with_seed_phrase<S, H, K, C, R>(
    storage: &mut S,
    client: &mut SyncHttpClient<'_, H, K>,
    crypto: &C,
    rng: &mut R,
    seed_phrase: &str,
    options: &SeedPhraseRecoveryOptions<'_>,
    now_iso: &str,
) -> Result<SeedPhraseRecoveryOutcome, SyncError>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
    C: BulkCryptoPort + ?Sized,
    R: RngPort + ?Sized,
{
    let parsed = match read_seed_phrase(seed_phrase) {
        Ok(p) => p,
        Err(err) => {
            let reason = match err {
                SeedPhraseError::WrongWordCount => "seed phrase must contain exactly 24 words",
                SeedPhraseError::UnknownWord => "seed phrase contains an unrecognized word",
                SeedPhraseError::InvalidChecksum => "seed phrase checksum is invalid",
            };
            return Ok(SeedPhraseRecoveryOutcome::InvalidSeedPhrase {
                reason: reason.to_owned(),
            });
        }
    };
    let derived = derive_identity_key_pairs(&parsed.entropy)?;
    let root_signing_fp = hex_lower(&sha256_bytes(&derived.signing_public_key));
    let root_recovery_fp = hex_lower(&sha256_bytes(&derived.encapsulation_public_key));
    if let Some(expected) = options.expected_root_fingerprint
        && expected != root_signing_fp
    {
        return Err(SyncError::Protocol(
            "clear or switch away from the active identity before recovering another account"
                .to_owned(),
        ));
    }
    let root_keys = RootKeyMaterial {
        signing_public_key: derived.signing_public_key,
        signing_secret_key: derived.signing_secret_key,
        recovery_public_key: derived.encapsulation_public_key,
        recovery_secret_key: derived.encapsulation_secret_key,
    };

    let previous_session = client.session().cloned();
    client.clear_session();
    let (user_id, enrolled, device_auth) = match authenticate_and_enroll_recovery(
        storage, client, crypto, rng, &root_keys, options, now_iso,
    ) {
        Ok(res) => res,
        Err(err) => {
            restore_previous_session(client, previous_session);
            return Err(err);
        }
    };

    let api_origin = client.api_origin().to_owned();
    let raw_secrets = copy_zeroized_secrets(&enrolled.key_epoch_secrets);
    let enrollment_row = build_enrollment_row(&EnrollmentRowSpec {
        api_origin: &api_origin,
        user_id: &user_id,
        status: DeviceEnrollmentStatus::Enrolled,
        keys: &enrolled.device_keys,
        secrets: &raw_secrets,
        chain_version: i64::from(enrolled.chain_version),
        chain_state_hash: &enrolled.chain_state_hash,
        now_iso,
    })?;
    let checkpoint = UserDeviceChainCheckpoint {
        identity_trust_domain: api_origin.clone(),
        user_id: user_id.clone(),
        root_signing_key_fingerprint: root_signing_fp.clone(),
        root_recovery_key_fingerprint: root_recovery_fp.clone(),
        version: i64::from(enrolled.chain_version),
        state_hash: enrolled.chain_state_hash.clone(),
        updated_at: now_iso.to_owned(),
    };
    let persisted = match persist_recovered_identity_atomically(
        storage,
        &api_origin,
        &user_id,
        &root_keys,
        &checkpoint,
        &enrollment_row,
        now_iso,
    ) {
        Ok(saved) => saved,
        Err(err) => {
            client.revoke_token_best_effort(&device_auth.session.token);
            restore_previous_session(client, previous_session);
            return Err(err);
        }
    };

    Ok(SeedPhraseRecoveryOutcome::Recovered(Box::new(
        RecoveredIdentityOutcome {
            authenticated: device_auth,
            enrollment: persisted,
            chain_version: enrolled.chain_version,
            chain_state_hash: enrolled.chain_state_hash,
            key_epoch: enrolled.key_epoch,
            removed_device_count: enrolled.removed_device_count,
            root_signing_key_fingerprint: root_signing_fp,
            root_recovery_key_fingerprint: root_recovery_fp,
            key_epoch_secrets: enrolled.key_epoch_secrets,
        },
    )))
}

fn authenticate_and_enroll_recovery<S, H, K, C, R>(
    storage: &mut S,
    client: &mut SyncHttpClient<'_, H, K>,
    crypto: &C,
    rng: &mut R,
    root_keys: &RootKeyMaterial,
    options: &SeedPhraseRecoveryOptions<'_>,
    now_iso: &str,
) -> Result<
    (
        String,
        super::device_recovery_enroll::EnrolledRecoveryState,
        AuthenticatedSession,
    ),
    SyncError,
>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
    C: BulkCryptoPort + ?Sized,
    R: RngPort + ?Sized,
{
    let single_use = options.two_factor.is_some() && !options.remember_device;
    let root_auth_opts = AuthenticateOptions {
        user_id: None,
        challenge_hex: None,
        two_factor: options.two_factor.clone(),
        remember_device: options.remember_device,
        single_use_device_token: single_use,
        two_factor_device_token: if options.two_factor.is_some() {
            None
        } else {
            options.two_factor_device_token
        },
    };
    let root_auth = authenticate_with_signing_key(
        client,
        rng,
        &root_keys.signing_public_key,
        &root_keys.signing_secret_key,
        &root_auth_opts,
    )?;
    let root_token = root_auth.session.token.clone();
    let user_id = root_auth.session.user_id.clone();

    let enrolled = match enroll_recovered_device(
        storage,
        client,
        crypto,
        rng,
        &RecoveryEnrollInput {
            user_id: &user_id,
            root_keys,
            options,
            now_iso,
        },
    ) {
        Ok(state) => state,
        Err(err) => {
            client.revoke_token_best_effort(&root_token);
            return Err(err);
        }
    };

    let handoff_tf_token = root_auth
        .two_factor_device_token
        .as_deref()
        .or(options.two_factor_device_token);
    let device_auth_opts = AuthenticateOptions {
        user_id: Some(user_id.as_str()),
        two_factor_device_token: handoff_tf_token,
        ..AuthenticateOptions::default()
    };
    let mut device_auth = match authenticate_with_signing_key(
        client,
        rng,
        &enrolled.device_keys.signing_public_key,
        &enrolled.device_keys.signing_secret_key,
        &device_auth_opts,
    ) {
        Ok(auth) => auth,
        Err(err) => {
            client.revoke_token_best_effort(&root_token);
            return Err(err);
        }
    };
    if !options.remember_device && options.two_factor.is_some() {
        device_auth.two_factor_device_token = None;
    } else if options.remember_device && device_auth.two_factor_device_token.is_none() {
        device_auth.two_factor_device_token = root_auth.two_factor_device_token;
    }
    Ok((user_id, enrolled, device_auth))
}

fn restore_previous_session<H: HttpPort + ?Sized, K: ClockPort + ?Sized>(
    client: &mut SyncHttpClient<'_, H, K>,
    previous: Option<crate::sync::http::SessionContext>,
) {
    client.clear_session();
    if let Some(prev) = previous {
        let _ = client.set_session(prev);
    }
}

fn persist_recovered_identity_atomically<S: StoragePort + ?Sized>(
    storage: &mut S,
    api_origin: &str,
    user_id: &str,
    root_keys: &RootKeyMaterial,
    checkpoint: &UserDeviceChainCheckpoint,
    enrollment_row: &UserDeviceEnrollment,
    now_iso: &str,
) -> Result<UserDeviceEnrollment, SyncError> {
    let mut inner_err: Option<SyncError> = None;
    let res = run_in_savepoint(storage, "recover_seed_phrase", |tx| {
        if let Err(err) = self_pin_root_identity(
            tx,
            api_origin,
            user_id,
            &root_keys.signing_public_key,
            &root_keys.recovery_public_key,
            now_iso,
        ) {
            inner_err = Some(err);
            return Err(RepoError::Conflict("recovery self-pin failed".to_owned()));
        }
        let _ = advance_user_device_chain_checkpoint(tx, checkpoint)?;
        save_user_device_enrollment(tx, enrollment_row, true)
    });
    if let Some(err) = inner_err {
        return Err(err);
    }
    Ok(res?)
}
