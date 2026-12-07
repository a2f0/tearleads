//! A user's device chain: `userDeviceChain.ts` of `@tearleads/crypto`.
//!
//! A chain is verified one link at a time against the root identity a peer
//! pins. A link is a signed state with exactly the public keys it introduces.
//! [`ChainRun`] reads links in order against the chain verified so far and
//! answers what they add to it; the signatures it reaches are obligations,
//! which the caller checks before it trusts the answer.

use super::entry::SignerKind;
use super::fields::{FingerprintedKey, KeyRefusal, KeySuite, fingerprint, read_fingerprinted_key};
use super::link::UserDeviceStateLink;
use super::progress::{
    AddedDevice, ChainAdvance, ChainDevice, HeldSigningKey, OpenedKeyEpoch, UserDeviceChain,
};
use super::state::UserDeviceState;
use super::transition::transition_mismatch;
use crate::keying::{
    JsValue, KeyingResult, KeyingVerificationCode, Obligations, refuse, refuse_error,
};

/// The root identity every chain is verified against.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RootIdentity<'a> {
    user_id: &'a str,
    root_signing_public_key: &'a [u8],
    root_signing_key_fingerprint: String,
    root_recovery_key_fingerprint: String,
}

impl<'a> RootIdentity<'a> {
    /// The identity of `user_id` under the root keys given.
    #[must_use]
    pub fn new(
        user_id: &'a str,
        root_signing_public_key: &'a [u8],
        root_recovery_public_key: &[u8],
    ) -> Self {
        Self {
            user_id,
            root_signing_public_key,
            root_signing_key_fingerprint: fingerprint(root_signing_public_key),
            root_recovery_key_fingerprint: fingerprint(root_recovery_public_key),
        }
    }

    /// `assertRootIdentity`: a state or a chain is bound to this identity.
    fn assert_owns(
        &self,
        user_id: &str,
        root_signing_key_fingerprint: &str,
        root_recovery_key_fingerprint: &str,
    ) -> KeyingResult<()> {
        if self.user_id != user_id
            || self.root_signing_key_fingerprint != root_signing_key_fingerprint
            || self.root_recovery_key_fingerprint != root_recovery_key_fingerprint
        {
            return refuse(
                KeyingVerificationCode::ObjectMismatch,
                "user device state does not belong to the pinned root identity",
            );
        }
        Ok(())
    }

    fn assert_owns_chain(&self, chain: &UserDeviceChain) -> KeyingResult<()> {
        self.assert_owns(
            &chain.user_id,
            &chain.root_signing_key_fingerprint,
            &chain.root_recovery_key_fingerprint,
        )
    }
}

/// How a run begins and ends, which is where verifying one link and verifying
/// a chain differ.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ChainMode {
    /// `advanceUserDeviceChain`: the links are read against the chain as it
    /// is, and a link is judged before the chain's own binding.
    Link,
    /// `verifyUserDeviceChain`: the chain given is held to the identity
    /// first, and a run that ends with no chain has no genesis.
    Chain,
}

/// One run of links against a chain.
#[derive(Debug)]
pub struct ChainRun<'i> {
    identity: &'i RootIdentity<'i>,
    mode: ChainMode,
    chain: Option<UserDeviceChain>,
    /// How many devices the chain held when the run started.
    held_devices: usize,
    advance: ChainAdvance,
}

/// The refusal of the key that settles first, as the TypeScript's concurrent
/// reads report it: before any digest, else after one, else after two; of two
/// at the same point, the earlier device's.
fn first_settled(refusals: Vec<(u8, KeyRefusal)>) -> Option<KeyRefusal> {
    refusals
        .into_iter()
        .min_by_key(|(digests, _)| *digests)
        .map(|(_, refusal)| refusal)
}

struct ReadDevice<'t> {
    signing: FingerprintedKey<'t>,
    encapsulation: FingerprintedKey<'t>,
}

/// Both keys of one added device, or its refusal and how many of its keys
/// had been hashed when it was reached.
fn read_device_keys<'t>(
    signing_key_fingerprint: &str,
    encapsulation_key_fingerprint: &str,
    signing_public_key: JsValue<'t>,
    encapsulation_public_key: JsValue<'t>,
) -> Result<ReadDevice<'t>, (u8, KeyRefusal)> {
    let signing = read_fingerprinted_key(
        KeySuite::MlDsa87,
        signing_key_fingerprint,
        "user device signing public key",
        signing_public_key,
    )
    .map_err(|refusal| (u8::from(refusal.after_digest), refusal))?;
    let encapsulation = read_fingerprinted_key(
        KeySuite::MlKem1024,
        encapsulation_key_fingerprint,
        "user device encapsulation public key",
        encapsulation_public_key,
    )
    .map_err(|refusal| (1 + u8::from(refusal.after_digest), refusal))?;
    Ok(ReadDevice {
        signing,
        encapsulation,
    })
}

impl<'i> ChainRun<'i> {
    /// Begins a run against `chain`, or against nothing to read genesis.
    ///
    /// # Errors
    ///
    /// In [`ChainMode::Chain`], `object_mismatch` for a chain that does not
    /// belong to `identity`.
    pub fn start(
        identity: &'i RootIdentity<'i>,
        chain: Option<UserDeviceChain>,
        mode: ChainMode,
    ) -> KeyingResult<Self> {
        // With no link to verify, nothing else ties saved progress to the
        // identity.
        if let (ChainMode::Chain, Some(chain)) = (mode, &chain) {
            identity.assert_owns_chain(chain)?;
        }
        Ok(Self {
            identity,
            mode,
            held_devices: chain.as_ref().map_or(0, |chain| chain.devices.len()),
            chain,
            advance: ChainAdvance::default(),
        })
    }

    /// The devices `link` adds, with keys proven against their signed
    /// fingerprints.
    fn read_added_devices(
        &self,
        link: &UserDeviceStateLink<'_>,
    ) -> KeyingResult<Vec<(AddedDevice, Vec<u8>)>> {
        let state = &link.state;
        let active = |device_id: &str| {
            self.chain.as_ref().is_some_and(|chain| {
                chain
                    .devices
                    .iter()
                    .any(|device| device.active && device.device_id == device_id)
            })
        };
        let added: Vec<_> = state
            .devices
            .iter()
            .filter(|device| !active(&device.device_id))
            .collect();
        let carried = added.len() == link.added_device_keys.len()
            && added
                .iter()
                .zip(&link.added_device_keys)
                .all(|(device, keys)| device.device_id == keys.device_id);
        if !carried {
            return refuse(
                KeyingVerificationCode::MissingDependency,
                "user device state link must carry keys for exactly the devices it adds",
            );
        }
        let mut devices = Vec::with_capacity(added.len());
        let mut refusals = Vec::new();
        for (device, keys) in added.into_iter().zip(&link.added_device_keys) {
            let read = read_device_keys(
                &device.signing_key_fingerprint,
                &device.encapsulation_key_fingerprint,
                keys.signing_public_key,
                keys.encapsulation_public_key,
            );
            match read {
                Ok(read) => devices.push((
                    AddedDevice {
                        device_id: device.device_id.clone(),
                        signing_public_key: read.signing.base64.to_owned(),
                        signing_key_fingerprint: device.signing_key_fingerprint.clone(),
                        encapsulation_public_key: read.encapsulation.base64.to_owned(),
                        encapsulation_key_fingerprint: device.encapsulation_key_fingerprint.clone(),
                        added_at: device.added_at.clone(),
                        added_version: state.version,
                        removed_version: None,
                    },
                    read.signing.bytes,
                )),
                Err(refusal) => refusals.push(refusal),
            }
        }
        match first_settled(refusals) {
            Some(settled) => Err(settled.refusal),
            None => Ok(devices),
        }
    }

    /// The key epoch `link` opens, or `None` when it keeps the head's.
    fn read_opened_key_epoch(
        &self,
        link: &UserDeviceStateLink<'_>,
    ) -> KeyingResult<Option<OpenedKeyEpoch>> {
        let state = &link.state;
        #[expect(
            clippy::float_cmp,
            reason = "JavaScript compares these numbers exactly"
        )]
        let opens = self
            .chain
            .as_ref()
            .is_none_or(|chain| state.key_epoch != chain.head_key_epoch);
        if !opens {
            if !link.user_encryption_public_key.is_null() {
                return refuse(
                    KeyingVerificationCode::InvalidShape,
                    "user device state link repeats a user encryption key the chain holds",
                );
            }
            return Ok(None);
        }
        let key = read_fingerprinted_key(
            KeySuite::MlKem1024,
            &state.user_encryption_key_fingerprint,
            "user encryption public key",
            link.user_encryption_public_key,
        )
        .map_err(|refusal| refusal.refusal)?;
        Ok(Some(OpenedKeyEpoch {
            key_epoch: state.key_epoch,
            user_encryption_public_key: key.base64.to_owned(),
            user_encryption_key_fingerprint: state.user_encryption_key_fingerprint.clone(),
            opened_version: state.version,
        }))
    }

    /// The key a state's signature must verify under: the root's, or the one
    /// the chain holds for the signing device.
    fn signer_public_key(&self, state: &UserDeviceState) -> KeyingResult<&[u8]> {
        if state.signer_kind == SignerKind::Root {
            return Ok(self.identity.root_signing_public_key);
        }
        let signer = self.chain.as_ref().and_then(|chain| {
            chain
                .devices
                .iter()
                .find(|device| state.signer_device_id.as_deref() == Some(&device.device_id))
        });
        match signer.map(|device| &device.signing_public_key) {
            Some(HeldSigningKey::Bytes(key)) => Ok(key),
            Some(HeldSigningKey::Undecodable(thrown)) => refuse_error(thrown.clone()),
            Some(HeldSigningKey::Absent) => {
                refuse_error("user device chain does not hold its signer's signing key")
            }
            None => refuse(
                KeyingVerificationCode::Unauthorized,
                "user device state signer is unknown",
            ),
        }
    }

    /// Reads one link against the chain so far and extends the chain by it.
    /// The link's signature becomes an obligation: the chain is extended as
    /// if it held, and nothing of the run is to be trusted until it does.
    ///
    /// # Errors
    ///
    /// The refusal the TypeScript gives the link, every one of which needs
    /// no signature mathematics. The run is then over.
    pub fn advance(
        &mut self,
        link: JsValue<'_>,
        obligations: &mut Obligations,
    ) -> KeyingResult<()> {
        let link = UserDeviceStateLink::normalize(link)?;
        let state = &link.state;
        self.identity.assert_owns(
            &state.user_id,
            &state.root_signing_key_fingerprint,
            &state.root_recovery_key_fingerprint,
        )?;
        if let Some(chain) = &self.chain {
            self.identity.assert_owns_chain(chain)?;
        }
        if let Some(mismatch) = transition_mismatch(self.chain.as_ref(), state) {
            return Err(mismatch.refusal());
        }
        let added = self.read_added_devices(&link)?;
        let opened = self.read_opened_key_epoch(&link)?;
        // Every cheap refusal is above: one ML-DSA verification is the costly
        // step.
        state.require_signature(link.signature, self.signer_public_key(state)?, obligations)?;
        let state_hash = state.hash()?;
        self.extend(link.state, state_hash, added, opened);
        Ok(())
    }

    fn extend(
        &mut self,
        state: UserDeviceState,
        state_hash: [u8; 32],
        added: Vec<(AddedDevice, Vec<u8>)>,
        opened: Option<OpenedKeyEpoch>,
    ) {
        let mut chain = self.chain.take().unwrap_or_else(|| UserDeviceChain {
            user_id: String::new(),
            root_signing_key_fingerprint: String::new(),
            root_recovery_key_fingerprint: String::new(),
            head_version: 0.0,
            head_key_epoch: 0.0,
            head_user_encryption_key_fingerprint: String::new(),
            head_state_hash: None,
            devices: Vec::new(),
            key_epoch_fingerprints: Vec::new(),
        });
        for (position, device) in chain.devices.iter_mut().enumerate() {
            let kept = state
                .devices
                .iter()
                .any(|entry| entry.device_id == device.device_id);
            if !device.active || kept {
                continue;
            }
            device.active = false;
            match position.checked_sub(self.held_devices) {
                None => self.advance.removals.push((position, state.version)),
                Some(added_position) => {
                    if let Some(added) = self.advance.added_devices.get_mut(added_position) {
                        added.removed_version = Some(state.version);
                    }
                }
            }
        }
        for (device, signing_key) in added {
            chain.devices.push(ChainDevice {
                device_id: device.device_id.clone(),
                signing_key_fingerprint: device.signing_key_fingerprint.clone(),
                encapsulation_key_fingerprint: device.encapsulation_key_fingerprint.clone(),
                added_at: device.added_at.clone(),
                active: true,
                signing_public_key: HeldSigningKey::Bytes(signing_key),
            });
            self.advance.added_devices.push(device);
        }
        if let Some(opened) = opened {
            chain
                .key_epoch_fingerprints
                .push(opened.user_encryption_key_fingerprint.clone());
            self.advance.opened_key_epochs.push(opened);
        }
        chain.user_id.clone_from(&state.user_id);
        chain
            .root_signing_key_fingerprint
            .clone_from(&state.root_signing_key_fingerprint);
        chain
            .root_recovery_key_fingerprint
            .clone_from(&state.root_recovery_key_fingerprint);
        chain.head_version = state.version;
        chain.head_key_epoch = state.key_epoch;
        chain
            .head_user_encryption_key_fingerprint
            .clone_from(&state.user_encryption_key_fingerprint);
        chain.head_state_hash = Some(crate::encode_lower_hex(&state_hash));
        self.chain = Some(chain);
        self.advance.state_hashes.push(state_hash);
        self.advance.head = Some(state);
    }

    /// Ends the run and answers what its links added.
    ///
    /// # Errors
    ///
    /// In [`ChainMode::Chain`], `missing_dependency` for a run that started
    /// from nothing and read no link.
    pub fn finish(self) -> KeyingResult<ChainAdvance> {
        if self.mode == ChainMode::Chain && self.chain.is_none() {
            return refuse(
                KeyingVerificationCode::MissingDependency,
                "user device chain has no genesis state",
            );
        }
        Ok(self.advance)
    }
}
