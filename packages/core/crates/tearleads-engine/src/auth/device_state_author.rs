//! Verified user device-state bundle authoring (`authorUserDeviceState`).

use serde_json::Value;
use tearleads_client::ports::{BulkCryptoPort, RngPort};
use tearleads_client::repos::identity_pins::UserDeviceChainCheckpoint;
use tearleads_core::canonical::compare_canonical_strings;
use tearleads_core::hash::sha256_bytes;
use tearleads_core::keying::base64::encode_canonical_base64;
use tearleads_core::keying::device::chain::{ChainMode, ChainRun, RootIdentity};
use tearleads_core::keying::device::entry::SignerKind;
use tearleads_core::keying::device::envelopes::{
    normalize_user_key_envelopes, user_key_envelopes_hash, user_key_envelopes_matching_state,
};
use tearleads_core::keying::device::keyring::SealedUserKeyring;
use tearleads_core::keying::device::progress::{ChainAdvance, UserDeviceChain};
use tearleads_core::keying::device::state::UserDeviceState;
use tearleads_core::keying::limits::USER_DEVICE_STATE_SUITE;
use tearleads_core::keying::{Obligations, read_artifact};
use tearleads_core::pqc::ml_dsa87_sign;
use zeroize::Zeroizing;

use super::device_enrollment::RootKeyMaterial;
use super::device_field_update::DeviceFieldUpdate;
use super::device_keys::UserDeviceDescriptor;
use super::device_state_envelopes::{
    assert_previous_epoch_secrets, build_added_entries, build_kept_entries, build_key_envelopes,
    build_sealed_keyring, select_kept_devices,
};
use crate::sync::crypto::derive_user_encryption_key_pair;
use crate::sync::{SyncError, artifact_from_json, f64_to_u64, hex_lower, verify_obligations};

/// Public keys for an existing or newly added device in a device-state transition.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DevicePublicKeys {
    /// ML-DSA-87 signing public key (`2,592` bytes).
    pub signing_public_key: Vec<u8>,
    /// ML-KEM-1024 encapsulation public key (`1,568` bytes).
    pub encapsulation_public_key: Vec<u8>,
}

/// New device to add in [`author_user_device_state`].
#[derive(Debug, Clone)]
pub struct AuthoredDeviceSpec<'a> {
    /// Device `UUIDv4`.
    pub device_id: &'a str,
    /// ML-DSA-87 signing public key (`2,592` bytes).
    pub signing_public_key: &'a [u8],
    /// ML-KEM-1024 encapsulation public key (`1,568` bytes).
    pub encapsulation_public_key: &'a [u8],
    /// Optional initial display label.
    pub label: Option<&'a str>,
    /// Optional platform/OS descriptor.
    pub descriptor: Option<&'a UserDeviceDescriptor>,
}

/// Signing authority for [`author_user_device_state`].
#[derive(Clone, Copy)]
pub enum DeviceStateSigner<'a> {
    /// Root identity signing key.
    Root {
        /// Root ML-DSA-87 secret key.
        signing_secret_key: &'a [u8],
    },
    /// Active enrolled device signing key.
    Device {
        /// Signing device UUID.
        device_id: &'a str,
        /// Device ML-DSA-87 secret key.
        signing_secret_key: &'a [u8],
    },
}

impl std::fmt::Debug for DeviceStateSigner<'_> {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Root { .. } => f.write_str("DeviceStateSigner::Root([REDACTED])"),
            Self::Device { device_id, .. } => f
                .debug_struct("DeviceStateSigner::Device")
                .field("device_id", device_id)
                .field("signing_secret_key", &"[REDACTED]")
                .finish(),
        }
    }
}

/// Inputs for authoring a signed, self-verified `UserDeviceStateBundle`.
pub struct AuthorDeviceStateInput<'a> {
    /// User `UUIDv4`.
    pub user_id: &'a str,
    /// Root ML-DSA-87 public key (`2,592` bytes).
    pub root_signing_public_key: &'a [u8],
    /// Root ML-KEM-1024 public key (`1,568` bytes).
    pub root_recovery_public_key: &'a [u8],
    /// Verified prior chain + head state + device public keys, or `None` for genesis.
    pub previous: Option<PreviousChainContext<'a>>,
    /// Devices to add in this transition.
    pub add_devices: &'a [AuthoredDeviceSpec<'a>],
    /// Active device IDs to remove in this transition.
    pub remove_device_ids: &'a [&'a str],
    /// A new label or descriptor for one kept active device, whoever wrote the old one.
    pub update_field: Option<(&'a str, &'a DeviceFieldUpdate)>,
    /// All key epoch secrets `1..=target_epoch` (oldest first); appending rotates epoch.
    pub key_epoch_secrets: &'a [Zeroizing<[u8; 32]>],
    /// Root or active device signing key.
    pub signer: DeviceStateSigner<'a>,
    /// Canonical ISO-8601 `signedAt` timestamp.
    pub signed_at: &'a str,
}

tearleads_core::debug_fields! { |it| AuthorDeviceStateInput<'_> {
    user_id, root_signing_public_key, root_recovery_public_key, previous, add_devices,
    remove_device_ids, update_field,
    key_epoch_secrets = format!("[{} redacted]", it.key_epoch_secrets.len()), signer, signed_at
} }

impl<'a> AuthorDeviceStateInput<'a> {
    /// A state that the root key signs, which changes nothing yet. It is the first one unless
    /// the caller sets `previous`.
    #[must_use]
    pub fn signed_by_root(user_id: &'a str, root: &'a RootKeyMaterial, signed_at: &'a str) -> Self {
        Self {
            user_id,
            root_signing_public_key: &root.signing_public_key,
            root_recovery_public_key: &root.recovery_public_key,
            previous: None,
            add_devices: &[],
            remove_device_ids: &[],
            update_field: None,
            key_epoch_secrets: &[],
            signer: DeviceStateSigner::Root {
                signing_secret_key: &root.signing_secret_key,
            },
            signed_at,
        }
    }
}

/// Prior verified chain state needed to author a successor transition.
#[derive(Debug)]
pub struct PreviousChainContext<'a> {
    /// Verified user device chain up to the previous head.
    pub chain: &'a UserDeviceChain,
    /// Verified previous head `UserDeviceState` (carries sealed labels/descriptors).
    pub head_state: &'a UserDeviceState,
    /// Active device public keys keyed by `device_id`.
    pub device_public_keys: &'a tearleads_core::canonical::StringMap<DevicePublicKeys>,
}

/// Self-verified authored `CommitUserDeviceStateRequest` ready for `PUT /auth/device-state`
/// or `POST /auth/register`.
#[derive(Debug, Clone)]
pub struct AuthoredDeviceStateBundle {
    /// Complete wire JSON `{ link, keyEnvelopes, sealedUserKeyring }`.
    pub bundle_json: Value,
    /// Verified authored `UserDeviceState`.
    pub head_state: UserDeviceState,
    /// 64-hex canonical `computeUserDeviceStateHash` of the authored state.
    pub state_hash: String,
    /// Authored chain version (`>= 1`).
    pub version: u32,
    /// Authored key epoch (`>= 1`).
    pub key_epoch: u32,
    /// Verified `ChainAdvance` produced by `ChainRun` self-verification.
    pub advance: ChainAdvance,
}

impl AuthoredDeviceStateBundle {
    /// This state as the newest one that an install has verified.
    pub(crate) fn checkpoint(&self, api_origin: &str, now_iso: &str) -> UserDeviceChainCheckpoint {
        let state = &self.head_state;
        UserDeviceChainCheckpoint {
            identity_trust_domain: api_origin.to_owned(),
            user_id: state.user_id.clone(),
            root_signing_key_fingerprint: state.root_signing_key_fingerprint.clone(),
            root_recovery_key_fingerprint: state.root_recovery_key_fingerprint.clone(),
            version: i64::from(self.version),
            state_hash: self.state_hash.clone(),
            updated_at: now_iso.to_owned(),
        }
    }
}

/// Builds, signs, and self-verifies the next `UserDeviceStateBundle` via
/// `ChainRun`, `verify_obligations`, `user_key_envelopes_matching_state`, and
/// `SealedUserKeyring::matching_state`.
///
/// # Errors
/// Returns [`SyncError`] on invalid inputs, mismatched epoch secrets, crypto
/// failures, or any keying-verifier refusal.
pub fn author_user_device_state<C>(
    crypto: &C,
    rng: &mut dyn RngPort,
    input: &AuthorDeviceStateInput<'_>,
) -> Result<AuthoredDeviceStateBundle, SyncError>
where
    C: BulkCryptoPort + ?Sized,
{
    let Some(current_secret) = input.key_epoch_secrets.last() else {
        return Err(SyncError::crypto(
            "authoring a user device state requires at least one key epoch secret",
        ));
    };
    let target_epoch = u32::try_from(input.key_epoch_secrets.len())
        .map_err(|_| SyncError::crypto("key epoch count exceeds u32"))?;
    assert_previous_epoch_secrets(input.previous.as_ref(), input.key_epoch_secrets)?;

    let user_enc_pair = derive_user_encryption_key_pair(current_secret)?;
    let user_enc_fp = hex_lower(&sha256_bytes(&user_enc_pair.public_key));
    let root_signing_fp = hex_lower(&sha256_bytes(input.root_signing_public_key));
    let root_recovery_fp = hex_lower(&sha256_bytes(input.root_recovery_public_key));

    let kept = select_kept_devices(input.previous.as_ref(), input.remove_device_ids)?;
    let envelopes_json = build_key_envelopes(
        rng,
        current_secret,
        input.previous.as_ref(),
        &kept,
        input.add_devices,
        input.root_recovery_public_key,
    )?;
    let env_art = artifact_from_json(&envelopes_json)?;
    let key_envelopes_hash = hex_lower(&read_artifact(Some(&env_art), "keyEnvelopes", |val| {
        let envs = normalize_user_key_envelopes(val)?;
        user_key_envelopes_hash(&envs)
    })??);

    let (keyring_json, keyring_hash) = build_sealed_keyring(
        crypto,
        rng,
        input.user_id,
        current_secret,
        input.key_epoch_secrets,
    )?;

    let mut device_entries =
        build_kept_entries(crypto, rng, input, &kept, current_secret, target_epoch)?;
    device_entries.extend(build_added_entries(crypto, rng, input, current_secret)?);
    tearleads_core::canonical::sort_stable_by(&mut device_entries, |a, b| {
        compare_canonical_strings(&a.device_id, &b.device_id)
    });

    let (version, prev_state_hash, same_epoch) = match input.previous.as_ref() {
        Some(prev) => {
            let prev_ver = u32::try_from(f64_to_u64(prev.chain.head_version)?)
                .map_err(|_| SyncError::protocol("previous chain version exceeds u32"))?;
            let prev_epoch = u32::try_from(f64_to_u64(prev.chain.head_key_epoch)?)
                .map_err(|_| SyncError::protocol("previous key epoch exceeds u32"))?;
            (
                prev_ver + 1,
                prev.chain.head_state_hash.clone(),
                prev_epoch == target_epoch,
            )
        }
        None => (1, None, false),
    };

    let resolved = resolve_signer(input, &root_signing_fp)?;
    let unsigned_state = UserDeviceState {
        user_id: input.user_id.to_owned(),
        version: f64::from(version),
        prev_state_hash,
        key_epoch: f64::from(target_epoch),
        root_signing_key_fingerprint: root_signing_fp,
        root_recovery_key_fingerprint: root_recovery_fp,
        user_encryption_key_fingerprint: user_enc_fp,
        devices: device_entries,
        key_envelopes_hash,
        sealed_user_keyring_hash: keyring_hash,
        signed_at: input.signed_at.to_owned(),
        signer_kind: resolved.kind,
        signer_device_id: resolved.device_id,
        signer_key_fingerprint: resolved.fingerprint,
    };
    let bundle_json = sign_and_assemble_bundle(
        rng,
        &BundleAssemblyInput {
            unsigned_state: &unsigned_state,
            signer_sk: resolved.secret_key,
            add_devices: input.add_devices,
            same_epoch,
            user_enc_pk: &user_enc_pair.public_key,
            envelopes_json: &envelopes_json,
            keyring_json: &keyring_json,
        },
    )?;

    let advance = self_verify_authored_bundle(input, &bundle_json)?;
    let state_hash = hex_lower(&unsigned_state.hash()?);
    Ok(AuthoredDeviceStateBundle {
        bundle_json,
        head_state: unsigned_state,
        state_hash,
        version,
        key_epoch: target_epoch,
        advance,
    })
}

struct BundleAssemblyInput<'a> {
    unsigned_state: &'a UserDeviceState,
    signer_sk: &'a [u8],
    add_devices: &'a [AuthoredDeviceSpec<'a>],
    same_epoch: bool,
    user_enc_pk: &'a [u8],
    envelopes_json: &'a Value,
    keyring_json: &'a Value,
}

fn sign_and_assemble_bundle(
    rng: &mut dyn RngPort,
    input: &BundleAssemblyInput<'_>,
) -> Result<Value, SyncError> {
    let signing_bytes = input.unsigned_state.signing_bytes()?;
    let mut hedge = Zeroizing::new([0_u8; 32]);
    rng.fill_bytes(&mut *hedge)?;
    let sig_b64 = encode_canonical_base64(&ml_dsa87_sign(
        &signing_bytes,
        input.signer_sk,
        &*hedge,
        &[],
        false,
    )?);
    let state_json = state_to_signed_json(input.unsigned_state, &sig_b64);

    let mut added_keys: Vec<Value> = input
        .add_devices
        .iter()
        .map(|d| {
            crate::json_obj! {
                "deviceId": d.device_id,
                "signingPublicKey": encode_canonical_base64(d.signing_public_key),
                "encapsulationPublicKey": encode_canonical_base64(d.encapsulation_public_key),
            }
        })
        .collect();
    tearleads_core::canonical::sort_stable_by(&mut added_keys, |a, b| {
        compare_canonical_strings(
            a.get("deviceId").and_then(Value::as_str).unwrap_or(""),
            b.get("deviceId").and_then(Value::as_str).unwrap_or(""),
        )
    });
    let user_enc_pk_val = if input.same_epoch {
        Value::Null
    } else {
        Value::String(encode_canonical_base64(input.user_enc_pk))
    };
    Ok(crate::json_obj! {
        "link": crate::json_obj! {
            "state": state_json,
            "addedDeviceKeys": added_keys,
            "userEncryptionPublicKey": user_enc_pk_val,
        },
        "keyEnvelopes": input.envelopes_json,
        "sealedUserKeyring": input.keyring_json,
    })
}

struct ResolvedSigner<'a> {
    kind: SignerKind,
    device_id: Option<String>,
    fingerprint: String,
    secret_key: &'a [u8],
}

fn resolve_signer<'a>(
    input: &AuthorDeviceStateInput<'a>,
    root_signing_fp: &str,
) -> Result<ResolvedSigner<'a>, SyncError> {
    match input.signer {
        DeviceStateSigner::Root { signing_secret_key } => Ok(ResolvedSigner {
            kind: SignerKind::Root,
            device_id: None,
            fingerprint: root_signing_fp.to_owned(),
            secret_key: signing_secret_key,
        }),
        DeviceStateSigner::Device {
            device_id,
            signing_secret_key,
        } => {
            let dev = input
                .previous
                .as_ref()
                .and_then(|p| {
                    p.head_state
                        .devices
                        .iter()
                        .find(|d| d.device_id == device_id)
                })
                .ok_or_else(|| {
                    SyncError::protocol("signing device is not active in the chain head")
                })?;
            Ok(ResolvedSigner {
                kind: SignerKind::Device,
                device_id: Some(device_id.to_owned()),
                fingerprint: dev.signing_key_fingerprint.clone(),
                secret_key: signing_secret_key,
            })
        }
    }
}

fn state_to_signed_json(state: &UserDeviceState, signature_b64: &str) -> Value {
    let devices: Vec<Value> = state
        .devices
        .iter()
        .map(|d| {
            crate::json_obj! {
                "deviceId": &d.device_id,
                "signingKeyFingerprint": &d.signing_key_fingerprint,
                "encapsulationKeyFingerprint": &d.encapsulation_key_fingerprint,
                "addedAt": &d.added_at,
                "encryptedLabel": &d.encrypted_label,
                "encryptedDescriptor": &d.encrypted_descriptor,
            }
        })
        .collect();
    #[allow(clippy::cast_possible_truncation, clippy::cast_sign_loss)]
    let version_u64 = state.version as u64;
    #[allow(clippy::cast_possible_truncation, clippy::cast_sign_loss)]
    let key_epoch_u64 = state.key_epoch as u64;
    crate::json_obj! {
        "suite": USER_DEVICE_STATE_SUITE,
        "userId": &state.user_id,
        "version": version_u64,
        "prevStateHash": &state.prev_state_hash,
        "keyEpoch": key_epoch_u64,
        "rootSigningKeyFingerprint": &state.root_signing_key_fingerprint,
        "rootRecoveryKeyFingerprint": &state.root_recovery_key_fingerprint,
        "userEncryptionKeyFingerprint": &state.user_encryption_key_fingerprint,
        "devices": devices,
        "keyEnvelopesHash": &state.key_envelopes_hash,
        "sealedUserKeyringHash": &state.sealed_user_keyring_hash,
        "signedAt": &state.signed_at,
        "signerKind": state.signer_kind.as_str(),
        "signerDeviceId": &state.signer_device_id,
        "signerKeyFingerprint": &state.signer_key_fingerprint,
        "signature": signature_b64,
    }
}

fn self_verify_authored_bundle(
    input: &AuthorDeviceStateInput<'_>,
    bundle_json: &Value,
) -> Result<ChainAdvance, SyncError> {
    let identity = RootIdentity::new(
        input.user_id,
        input.root_signing_public_key,
        input.root_recovery_public_key,
    );
    let starting = input.previous.as_ref().map(|p| p.chain.clone());
    let mut run = ChainRun::start(&identity, starting, ChainMode::Chain)?;
    let mut obligations = Obligations::new();
    let link_val = bundle_json
        .get("link")
        .ok_or_else(|| SyncError::protocol("authored bundle missing link"))?;
    let link_art = artifact_from_json(link_val)?;
    read_artifact(Some(&link_art), "link", |v| {
        run.advance(v, &mut obligations)
    })??;
    verify_obligations(&obligations)?;
    let advance = run.finish()?;
    let head = advance
        .head
        .as_ref()
        .ok_or_else(|| SyncError::protocol("self-verified advance missing head"))?;
    let envs_art = artifact_from_json(
        bundle_json
            .get("keyEnvelopes")
            .ok_or_else(|| SyncError::protocol("authored bundle missing keyEnvelopes"))?,
    )?;
    read_artifact(Some(&envs_art), "keyEnvelopes", |v| {
        user_key_envelopes_matching_state(head, v)
    })??;
    let kr_art = artifact_from_json(bundle_json.get("sealedUserKeyring").unwrap_or(&Value::Null))?;
    read_artifact(Some(&kr_art), "sealedUserKeyring", |v| {
        SealedUserKeyring::matching_state(head, v)
    })??;
    Ok(advance)
}
