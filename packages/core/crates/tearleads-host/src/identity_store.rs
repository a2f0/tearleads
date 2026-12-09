//! Multi-identity Keychain recovery-key store matching
//! `packages/cli/src/recoveryKeyStore.ts`.

use zeroize::Zeroizing;

use crate::error::HostError;
use crate::identity_index::{
    SavedIdentity, TargetIdentityIndex, decode_identity_index, encode_identity_index,
    normalize_identity_label,
};
use crate::keychain::KeychainBackend;
use crate::targets::{TargetName, is_signing_fingerprint};

/// Keychain service holding per-identity recovery keys (`<target>:<fingerprint>`).
pub const RECOVERY_KEY_SERVICE: &str = "com.tearleads.cli.recovery-key";
/// Keychain service holding each target's saved-identity index (`<target>`).
pub const IDENTITIES_SERVICE: &str = "com.tearleads.cli.identities";

/// Multi-identity recovery key & index manager backed by any [`KeychainBackend`].
#[derive(Debug)]
pub struct RecoveryKeyStore<K: KeychainBackend> {
    backend: K,
}

impl<K: KeychainBackend> RecoveryKeyStore<K> {
    /// Wraps `backend` in a typed recovery-key store.
    #[must_use]
    pub const fn new(backend: K) -> Self {
        Self { backend }
    }

    /// Human-readable backend label.
    #[must_use]
    pub fn label(&self) -> &'static str {
        self.backend.label()
    }

    /// Reads the saved identity index for `target` (empty if absent).
    ///
    /// # Errors
    /// Returns [`HostError`] on keychain read failure or corrupted index.
    pub fn read_index(&self, target: TargetName) -> Result<TargetIdentityIndex, HostError> {
        let Some(raw) = self.backend.get(IDENTITIES_SERVICE, target.as_str())? else {
            return Ok(TargetIdentityIndex::default());
        };
        let text = std::str::from_utf8(&raw)
            .map_err(|_| HostError::InvalidInput("identity index is not valid UTF-8".to_owned()))?;
        decode_identity_index(text)
    }

    /// Saves a recovery key, upserts the identity in `target`'s index, and makes it active.
    ///
    /// # Errors
    /// Returns [`HostError`] on invalid fingerprint/label or keychain error.
    pub fn save_identity(
        &self,
        target: TargetName,
        identity: SavedIdentity,
        recovery_key: &str,
    ) -> Result<TargetIdentityIndex, HostError> {
        if !is_signing_fingerprint(&identity.signing_fingerprint) {
            return Err(HostError::InvalidInput(
                "signingFingerprint must be 64 lowercase hex characters".to_owned(),
            ));
        }
        if identity.user_id.trim().is_empty() {
            return Err(HostError::InvalidInput(
                "userId must be non-empty".to_owned(),
            ));
        }
        let mut idx = self.read_index(target)?;
        let normalized_label = match &identity.label {
            Some(lbl) => {
                let norm = normalize_identity_label(lbl)?;
                if idx.identities.iter().any(|existing| {
                    existing.signing_fingerprint != identity.signing_fingerprint
                        && existing.label.as_deref() == Some(norm.as_str())
                }) {
                    return Err(HostError::InvalidInput(format!(
                        "label '{norm}' is already used by another identity on {target}"
                    )));
                }
                Some(norm)
            }
            None => None,
        };
        let normalized = SavedIdentity {
            signing_fingerprint: identity.signing_fingerprint,
            user_id: identity.user_id,
            label: normalized_label,
        };
        let account = format!("{}:{}", target.as_str(), normalized.signing_fingerprint);
        self.backend
            .set(RECOVERY_KEY_SERVICE, &account, recovery_key.as_bytes())?;
        idx.identities
            .retain(|i| i.signing_fingerprint != normalized.signing_fingerprint);
        idx.active = Some(normalized.signing_fingerprint.clone());
        idx.identities.push(normalized);
        idx.identities
            .sort_by(|a, b| a.signing_fingerprint.cmp(&b.signing_fingerprint));
        let encoded = encode_identity_index(&idx)?;
        self.backend
            .set(IDENTITIES_SERVICE, target.as_str(), encoded.as_bytes())?;
        Ok(idx)
    }

    /// Reads the saved recovery key for `(target, signing_fingerprint)`.
    ///
    /// # Errors
    /// Returns [`HostError`] on invalid fingerprint or keychain failure.
    pub fn read_recovery_key(
        &self,
        target: TargetName,
        signing_fingerprint: &str,
    ) -> Result<Option<Zeroizing<String>>, HostError> {
        if !is_signing_fingerprint(signing_fingerprint) {
            return Err(HostError::InvalidInput(
                "signingFingerprint must be 64 lowercase hex characters".to_owned(),
            ));
        }
        let account = format!("{}:{signing_fingerprint}", target.as_str());
        let Some(bytes) = self.backend.get(RECOVERY_KEY_SERVICE, &account)? else {
            return Ok(None);
        };
        let text = String::from_utf8(bytes.to_vec())
            .map_err(|_| HostError::InvalidInput("stored recovery key is not UTF-8".to_owned()))?;
        Ok(Some(Zeroizing::new(text)))
    }

    /// Resolves an identity by exact label or unique `>= 4`-char hex fingerprint prefix.
    ///
    /// # Errors
    /// Returns [`HostError::InvalidInput`] if no identity matches or prefix is ambiguous.
    pub fn resolve_identity(
        &self,
        target: TargetName,
        selector: Option<&str>,
    ) -> Result<SavedIdentity, HostError> {
        let idx = self.read_index(target)?;
        match selector {
            None => {
                let act = idx.active.as_deref().ok_or_else(|| {
                    HostError::InvalidInput(format!("no active identity saved for {target}"))
                })?;
                idx.identities
                    .into_iter()
                    .find(|i| i.signing_fingerprint == act)
                    .ok_or_else(|| {
                        HostError::InvalidInput(format!("active identity {act} missing from index"))
                    })
            }
            Some(sel) => resolve_by_selector(target, idx.identities, sel),
        }
    }

    /// Switches `target`'s active identity to the one selected by `selector`.
    ///
    /// # Errors
    /// Returns [`HostError`] if unresolved or keychain write fails.
    pub fn switch_active(
        &self,
        target: TargetName,
        selector: &str,
    ) -> Result<SavedIdentity, HostError> {
        let chosen = self.resolve_identity(target, Some(selector))?;
        let mut idx = self.read_index(target)?;
        idx.active = Some(chosen.signing_fingerprint.clone());
        let encoded = encode_identity_index(&idx)?;
        self.backend
            .set(IDENTITIES_SERVICE, target.as_str(), encoded.as_bytes())?;
        Ok(chosen)
    }

    /// Removes one saved identity's recovery key and updates `target`'s index.
    ///
    /// # Errors
    /// Returns [`HostError`] on invalid fingerprint or keychain error.
    pub fn remove_identity(
        &self,
        target: TargetName,
        signing_fingerprint: &str,
    ) -> Result<bool, HostError> {
        if !is_signing_fingerprint(signing_fingerprint) {
            return Err(HostError::InvalidInput(
                "signingFingerprint must be 64 lowercase hex characters".to_owned(),
            ));
        }
        // Validate and update the saved identity index BEFORE deleting the
        // secret so a failed index update never leaves a dangling index entry
        // pointing at an already-deleted recovery key.
        let mut idx = self.read_index(target)?;
        let before = idx.identities.len();
        idx.identities
            .retain(|i| i.signing_fingerprint != signing_fingerprint);
        if idx.active.as_deref() == Some(signing_fingerprint) {
            idx.active = idx
                .identities
                .first()
                .map(|i| i.signing_fingerprint.clone());
        }
        if idx.identities.is_empty() {
            let _ = self.backend.delete(IDENTITIES_SERVICE, target.as_str())?;
        } else {
            let encoded = encode_identity_index(&idx)?;
            self.backend
                .set(IDENTITIES_SERVICE, target.as_str(), encoded.as_bytes())?;
        }
        let account = format!("{}:{signing_fingerprint}", target.as_str());
        let removed_secret = self.backend.delete(RECOVERY_KEY_SERVICE, &account)?;
        Ok(removed_secret || idx.identities.len() < before)
    }

    /// Removes every saved identity and the index for `target`.
    ///
    /// Fails closed if the saved identity index is corrupted rather than
    /// deleting the index and stranding recovery keys in the OS Keychain.
    ///
    /// # Errors
    /// Returns [`HostError`] on corrupted index or keychain error.
    pub fn remove_all(&self, target: TargetName) -> Result<usize, HostError> {
        let idx = self.read_index(target)?;
        let mut count = 0_usize;
        for entry in &idx.identities {
            let account = format!("{}:{}", target.as_str(), entry.signing_fingerprint);
            if self.backend.delete(RECOVERY_KEY_SERVICE, &account)? {
                count = count.saturating_add(1);
            }
        }
        let _ = self.backend.delete(IDENTITIES_SERVICE, target.as_str())?;
        Ok(count)
    }
}

fn resolve_by_selector(
    target: TargetName,
    identities: Vec<SavedIdentity>,
    selector: &str,
) -> Result<SavedIdentity, HostError> {
    if let Some(by_label) = identities
        .iter()
        .find(|i| i.label.as_deref() == Some(selector))
    {
        return Ok(by_label.clone());
    }
    let lower = selector.to_ascii_lowercase();
    let valid_prefix = lower.len() >= 4
        && lower.len() <= 64
        && lower
            .bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b));
    if !valid_prefix {
        return Err(HostError::InvalidInput(format!(
            "no saved identity matching '{selector}' on {target}"
        )));
    }
    let matches: Vec<SavedIdentity> = identities
        .into_iter()
        .filter(|i| i.signing_fingerprint.starts_with(&lower))
        .collect();
    match matches.as_slice() {
        [only] => Ok(only.clone()),
        [] => Err(HostError::InvalidInput(format!(
            "no saved identity matching '{selector}' on {target}"
        ))),
        _ => Err(HostError::InvalidInput(format!(
            "identity prefix '{selector}' matches multiple identities on {target}"
        ))),
    }
}
