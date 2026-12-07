//! The wraps of a container's key: `normalizeContainerKeyWrap` and the wrap
//! checks of `containerKek.ts` in `@tearleads/crypto`.
//!
//! A wrap is the container's key encapsulated to one recipient. It is read
//! and never opened here: the ciphertext it carries is held only to be text.

use super::recipients::{ContainerKekRecipientTarget, target_key};
#[cfg(test)]
use crate::keying::Draft;
use crate::keying::container::grants::sort_unique;
use crate::keying::enums::{KekRecipientKind, normalize_kek_recipient_kind};
use crate::keying::reader::{Field, SortKey, assert_exact_keys, read_hash_string, read_string};
use crate::keying::{JsRecord, JsString, JsValue, KeyingResult, KeyingVerificationCode, refuse};

const WRAP: &str = "container key wrap";

/// One wrap of a container's key, as the container's server holds it.
#[derive(Debug, Clone)]
pub struct ContainerKeyWrap<'t> {
    /// The key epoch whose key is wrapped.
    pub container_key_epoch_id: JsString<'t>,
    /// Who the key is wrapped to: a user, a group, or the parent container.
    pub recipient_kind: KekRecipientKind,
    /// The user, the group, or the container.
    pub recipient_id: JsString<'t>,
    /// Which key epoch of the recipient the wrap is made to.
    pub recipient_key_epoch_id: JsString<'t>,
    /// What names the recipient's key. 64 hex characters.
    pub recipient_key_fingerprint: &'t str,
    /// The ML-KEM ciphertext: text that is not empty, and never read.
    pub kem_cipher_text: JsValue<'t>,
    /// The wrapped key: text that is not empty, and never read.
    pub wrapped_key: JsValue<'t>,
    /// The manifest whose recipients the wrap was made for.
    pub wrap_manifest_hash: &'t str,
    /// Where the wrap is in the list it was read from.
    pub index: usize,
    /// `containerKekRecipientTargetKey` of the wrap's recipient.
    pub target_key: SortKey,
}

/// `readString` for text that is held and not read: a string that is not
/// empty, whatever its code units are.
fn read_opaque<'t>(record: JsRecord<'t>, key: &str) -> KeyingResult<JsValue<'t>> {
    let value = record.get(key);
    if !value.is_string() || value.well_formed_str() == Some("") {
        let field = Field { label: WRAP, key };
        return refuse(
            KeyingVerificationCode::InvalidShape,
            format!("{field} must be a string"),
        );
    }
    Ok(value)
}

impl<'t> ContainerKeyWrap<'t> {
    /// `normalizeContainerKeyWrap`: the wrap `value` holds, which is at
    /// `index` of its list.
    ///
    /// # Errors
    ///
    /// The refusal of the first field that is not what a wrap requires, in
    /// the order the TypeScript reads them.
    pub fn normalize(value: JsValue<'t>, index: usize) -> KeyingResult<Self> {
        let record = assert_exact_keys(
            value,
            &[
                "containerKeyEpochId",
                "kemCipherText",
                "recipientId",
                "recipientKeyEpochId",
                "recipientKeyFingerprint",
                "recipientKind",
                "wrapManifestHash",
                "wrappedKey",
            ],
            WRAP,
        )?;
        let container_key_epoch_id = read_string(record, "containerKeyEpochId", WRAP)?;
        let recipient_kind = normalize_kek_recipient_kind(record.get("recipientKind"), WRAP)?;
        let recipient_id = read_string(record, "recipientId", WRAP)?;
        let recipient_key_epoch_id = read_string(record, "recipientKeyEpochId", WRAP)?;
        Ok(Self {
            container_key_epoch_id,
            recipient_kind,
            recipient_id,
            recipient_key_epoch_id,
            recipient_key_fingerprint: read_hash_string(record, "recipientKeyFingerprint", WRAP)?,
            kem_cipher_text: read_opaque(record, "kemCipherText")?,
            wrapped_key: read_opaque(record, "wrappedKey")?,
            wrap_manifest_hash: read_hash_string(record, "wrapManifestHash", WRAP)?,
            index,
            target_key: target_key(recipient_kind, recipient_id, recipient_key_epoch_id),
        })
    }

    /// `containerKeyWrapKey`: what a list holds one wrap of.
    fn key(&self) -> SortKey {
        SortKey::from(self.container_key_epoch_id)
            .then(":")
            .then(self.recipient_kind.as_str())
            .then(":")
            .then(self.recipient_id)
            .then(":")
            .then(self.recipient_key_epoch_id)
    }

    /// The wrap as the TypeScript hands it to the serializer.
    #[cfg(test)]
    pub(super) fn draft(&self) -> Draft<'t> {
        Draft::object([
            ("containerKeyEpochId", self.container_key_epoch_id.into()),
            ("recipientKind", self.recipient_kind.as_str().into()),
            ("recipientId", self.recipient_id.into()),
            ("recipientKeyEpochId", self.recipient_key_epoch_id.into()),
            (
                "recipientKeyFingerprint",
                self.recipient_key_fingerprint.into(),
            ),
            ("kemCipherText", self.kem_cipher_text.into()),
            ("wrappedKey", self.wrapped_key.into()),
            ("wrapManifestHash", self.wrap_manifest_hash.into()),
        ])
    }
}

/// Every wrap of `values`, in the canonical order of their keys.
pub(super) fn normalize_wraps<'t>(
    values: impl IntoIterator<Item = JsValue<'t>>,
) -> KeyingResult<Vec<ContainerKeyWrap<'t>>> {
    let wraps = values
        .into_iter()
        .zip(0..)
        .map(|(value, index)| ContainerKeyWrap::normalize(value, index))
        .collect::<KeyingResult<Vec<_>>>()?;
    let keys = wraps.iter().map(ContainerKeyWrap::key).collect();
    sort_unique(wraps, keys, "container key wraps contains a duplicate")
}

/// The target of `targets`, which are in the order of their keys, that
/// `key` names.
pub(super) fn target_of<'s, 't>(
    targets: &'s [ContainerKekRecipientTarget<'t>],
    key: &SortKey,
) -> Option<&'s ContainerKekRecipientTarget<'t>> {
    let end = targets.partition_point(|target| target.key <= *key);
    targets
        .get(end.checked_sub(1)?)
        .filter(|target| target.key == *key)
}

/// `assertWrapJustifiedByTargets`: `wrap` is made to one of `targets`, the
/// recipients of the manifest it was made at.
pub(super) fn assert_wrap_justified(
    wrap: &ContainerKeyWrap<'_>,
    targets: &[ContainerKekRecipientTarget<'_>],
) -> KeyingResult<()> {
    let Some(target) = target_of(targets, &wrap.target_key) else {
        return refuse(
            KeyingVerificationCode::MissingDependency,
            "container key wrap is not justified by its manifest",
        );
    };
    if target.recipient_key_fingerprint != wrap.recipient_key_fingerprint {
        return refuse(
            KeyingVerificationCode::HashMismatch,
            "container key wrap recipient fingerprint does not match justified target",
        );
    }
    Ok(())
}

/// `assertContainerKeyWrapsMatchTargets`: each of `targets` has its wrap
/// among `wraps`, and no wrap is to anyone else. Both are in the order of
/// their keys, and every wrap is of one key epoch, so the wraps are in the
/// order of their recipients' keys too.
pub(super) fn assert_wraps_match_targets(
    wraps: &[ContainerKeyWrap<'_>],
    targets: &[ContainerKekRecipientTarget<'_>],
) -> KeyingResult<()> {
    for target in targets {
        let end = wraps.partition_point(|wrap| wrap.target_key <= target.key);
        let wrap = end
            .checked_sub(1)
            .and_then(|last| wraps.get(last))
            .filter(|wrap| wrap.target_key == target.key);
        let Some(wrap) = wrap else {
            return refuse(
                KeyingVerificationCode::MissingDependency,
                "container KEK state is missing a required key wrap",
            );
        };
        if wrap.recipient_key_fingerprint != target.recipient_key_fingerprint {
            return refuse(
                KeyingVerificationCode::HashMismatch,
                "container key wrap recipient fingerprint does not match verified target",
            );
        }
    }
    if wraps.len() != targets.len() {
        return refuse(
            KeyingVerificationCode::MissingDependency,
            "container KEK state contains an extra key wrap",
        );
    }
    Ok(())
}
